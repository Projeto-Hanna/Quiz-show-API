import type { Server, Socket } from 'socket.io';
import { GameRoom } from '../GameRoom.js';
import {
  CreateRoomSchema,
  HostRoomAuthSchema,
  HostKickPlayerSchema,
} from '../types/schemas.js';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from '../types/game.js';
import {
  rooms,
  hostDisconnectTimers,
  countdownTimers,
  addSocketRoom,
  removeSocketRoom,
} from '../state.js';
import {
  generateRoomCode,
  clearRoomDisconnectTimers,
  clearRoomGameTimers,
  emitRoundResultToRoom,
  emitScoreboardToRoom,
  scheduleRoundTimer,
} from '../utils/roomUtils.js';
import {
  getSocketClientIp,
  safeTokenEquals,
  toClientErrorMessage,
} from '../utils/security.js';

const MAX_ACTIVE_ROOMS = Math.max(
  1,
  Number(process.env.MAX_ACTIVE_ROOMS) || 200,
);
const CREATE_ROOM_WINDOW_MS = 60 * 1000;
const CREATE_ROOM_MAX_PER_WINDOW = 5;
const createRoomTimestamps = new Map<string, number[]>();

function isCreateRoomRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (createRoomTimestamps.get(ip) ?? []).filter(
    (ts) => now - ts < CREATE_ROOM_WINDOW_MS,
  );
  if (recent.length >= CREATE_ROOM_MAX_PER_WINDOW) {
    createRoomTimestamps.set(ip, recent);
    return true;
  }
  recent.push(now);
  createRoomTimestamps.set(ip, recent);
  return false;
}

function authorizeHostRoom(
  rawPayload: unknown,
  unauthorizedMessage: string,
): { roomId: string; room: GameRoom } | { error: string } {
  const validation = HostRoomAuthSchema.safeParse(rawPayload ?? {});
  if (!validation.success) {
    return {
      error:
        validation.error.issues[0]?.message || 'Dados da sala inválidos.',
    };
  }
  const roomId = validation.data.roomId.toUpperCase();
  const room = rooms.get(roomId);
  if (!room || !safeTokenEquals(room.hostToken, validation.data.hostToken)) {
    return { error: unauthorizedMessage };
  }
  return { roomId, room };
}

export function registerHostEvents(
  io: Server<ClientToServerEvents, ServerToClientEvents>,
  socket: Socket<ClientToServerEvents, ServerToClientEvents>,
): void {
  socket.on('host:create_room', (rawPayload, callback) => {
    try {
      if (rooms.size >= MAX_ACTIVE_ROOMS) {
        return callback?.({
          success: false,
          error:
            'O servidor atingiu o limite máximo de salas ativas. Tente novamente em instantes.',
        });
      }

      const clientIp =
        (socket.data.clientIp as string | undefined) ||
        getSocketClientIp(socket);
      if (isCreateRoomRateLimited(clientIp)) {
        return callback?.({
          success: false,
          error:
            'Muitas salas criadas em sequência. Aguarde um minuto antes de criar outra.',
        });
      }

      const validation = CreateRoomSchema.safeParse(rawPayload ?? {});
      if (!validation.success) {
        return callback?.({
          success: false,
          error:
            validation.error.issues[0]?.message ||
            'Lista de perguntas inválida.',
        });
      }

      const roomId = generateRoomCode();
      const room = new GameRoom(
        roomId,
        socket.id,
        validation.data.questions,
        validation.data.timePerQuestion,
        validation.data.maxPlayers,
      );
      rooms.set(roomId, room);
      addSocketRoom(socket.id, roomId);

      socket.join(`room_${roomId}`);

      callback?.({
        success: true,
        roomId,
        hostToken: room.hostToken,
        summary: room.getLobbySummary(),
      });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:create_room'),
      });
    }
  });

  socket.on('host:rejoin_room', (rawPayload, callback) => {
    try {
      const validation = HostRoomAuthSchema.safeParse(rawPayload ?? {});
      if (!validation.success) {
        return callback?.({
          success: false,
          error:
            validation.error.issues[0]?.message ||
            'Dados de reconexão inválidos.',
        });
      }

      const roomId = validation.data.roomId.toUpperCase();
      const { hostToken } = validation.data;

      const room = rooms.get(roomId);
      const previousHostSocketId = room?.hostSocketId;
      if (!room || !room.reconnectHost(socket.id, hostToken)) {
        return callback?.({
          success: false,
          error: 'Sala não encontrada ou token de host inválido.',
        });
      }

      if (previousHostSocketId && previousHostSocketId !== socket.id) {
        removeSocketRoom(previousHostSocketId, roomId);
        io.sockets.sockets.get(previousHostSocketId)?.leave(`room_${roomId}`);
      }

      const timer = hostDisconnectTimers.get(roomId);
      if (timer) {
        clearTimeout(timer);
        hostDisconnectTimers.delete(roomId);
      }

      addSocketRoom(socket.id, roomId);
      socket.join(`room_${roomId}`);

      callback?.({
        success: true,
        summary: room.getLobbySummary(),
        sync: room.getSyncState(true),
      });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:rejoin_room'),
      });
    }
  });

  socket.on('host:start_game', (rawPayload, callback) => {
    try {
      const auth = authorizeHostRoom(
        rawPayload,
        'Apenas o Host pode iniciar a partida.',
      );
      if ('error' in auth) {
        return callback?.({ success: false, error: auth.error });
      }
      const { roomId, room } = auth;

      room.startGame();
      clearRoomGameTimers(roomId);

      io.to(`room_${roomId}`).emit('game:countdown', {
        countdownSeconds: 3,
        seconds: 3,
      });

      callback?.({ success: true });

      const timer = setTimeout(() => {
        countdownTimers.delete(roomId);
        if (!rooms.has(roomId) || room.status !== 'COUNTDOWN') return;

        const pubQ = room.startQuestion(0);
        const hostQ = room.getCurrentQuestionHost();

        io.to(room.hostSocketId).emit('game:question_started', {
          question: hostQ,
          isHost: true,
        });

        io.to(`room_${roomId}`)
          .except(room.hostSocketId)
          .emit('game:question_started', {
            question: pubQ,
            isHost: false,
          });

        scheduleRoundTimer(io, room);
      }, 3500);

      countdownTimers.set(roomId, timer);
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:start_game'),
      });
    }
  });

  socket.on('host:end_round', (rawPayload, callback) => {
    try {
      const auth = authorizeHostRoom(
        rawPayload,
        'Apenas o Host pode encerrar a rodada.',
      );
      if ('error' in auth) {
        return callback?.({ success: false, error: auth.error });
      }
      const { roomId, room } = auth;

      if (room.status === 'ROUND_RESULT' && room.lastRoundResult) {
        return callback?.({
          success: true,
          roundData: room.lastRoundResult,
        });
      }

      if (room.status !== 'QUESTION') {
        return callback?.({
          success: false,
          error: 'Nenhuma pergunta ativa no momento.',
        });
      }

      clearRoomGameTimers(roomId);
      const roundData = room.endRound();
      emitRoundResultToRoom(io, room, roundData);
      callback?.({ success: true, roundData });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:end_round'),
      });
    }
  });

  socket.on('host:show_scoreboard', (rawPayload, callback) => {
    try {
      const auth = authorizeHostRoom(
        rawPayload,
        'Apenas o Host pode acionar o placar.',
      );
      if ('error' in auth) {
        return callback?.({ success: false, error: auth.error });
      }
      const { roomId, room } = auth;

      if (
        room.status !== 'ROUND_RESULT' &&
        room.status !== 'SCOREBOARD'
      ) {
        return callback?.({
          success: false,
          error: 'Não é possível exibir o placar nesta fase.',
        });
      }

      clearRoomGameTimers(roomId);
      const scoreboard = room.showScoreboard();
      emitScoreboardToRoom(io, room, scoreboard, 'game:scoreboard');
      callback?.({ success: true, scoreboard });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:show_scoreboard'),
      });
    }
  });

  socket.on('host:next_question', (rawPayload, callback) => {
    try {
      const auth = authorizeHostRoom(
        rawPayload,
        'Apenas o Host pode avançar a pergunta.',
      );
      if ('error' in auth) {
        return callback?.({ success: false, error: auth.error });
      }
      const { roomId, room } = auth;

      if (room.status !== 'ROUND_RESULT' && room.status !== 'SCOREBOARD') {
        return callback?.({
          success: false,
          error: 'Encerre a rodada atual antes de avançar.',
        });
      }

      clearRoomGameTimers(roomId);
      const nextIndex = room.currentQuestionIndex + 1;
      const pubQ = room.startQuestion(nextIndex);

      if (!pubQ) {
        const finalScoreboard = room.finishGame();
        emitScoreboardToRoom(io, room, finalScoreboard, 'game:finished');
        return callback?.({ success: true, finished: true });
      }

      const hostQ = room.getCurrentQuestionHost();
      io.to(room.hostSocketId).emit('game:question_started', {
        question: hostQ,
        isHost: true,
      });
      io.to(`room_${roomId}`)
        .except(room.hostSocketId)
        .emit('game:question_started', {
          question: pubQ,
          isHost: false,
        });

      scheduleRoundTimer(io, room);
      callback?.({ success: true, finished: false });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:next_question'),
      });
    }
  });

  socket.on('host:end_game', (rawPayload, callback) => {
    try {
      const auth = authorizeHostRoom(
        rawPayload,
        'Apenas o Host pode encerrar o jogo.',
      );
      if ('error' in auth) {
        return callback?.({ success: false, error: auth.error });
      }
      const { roomId, room } = auth;

      clearRoomGameTimers(roomId);
      const finalScoreboard = room.finishGame();
      emitScoreboardToRoom(io, room, finalScoreboard, 'game:finished');
      callback?.({ success: true });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:end_game'),
      });
    }
  });

  socket.on('host:restart_game', (rawPayload, callback) => {
    try {
      const auth = authorizeHostRoom(
        rawPayload,
        'Apenas o Host pode reiniciar a partida.',
      );
      if ('error' in auth) {
        return callback?.({ success: false, error: auth.error });
      }
      const { roomId, room } = auth;

      clearRoomGameTimers(roomId);
      const summary = room.resetToLobby();
      io.to(`room_${roomId}`).emit('game:reset_to_lobby', { summary });
      callback?.({ success: true, summary });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:restart_game'),
      });
    }
  });

  socket.on('host:cancel_room', (rawPayload, callback) => {
    try {
      const auth = authorizeHostRoom(
        rawPayload,
        'Apenas o Host pode cancelar a sala.',
      );
      if ('error' in auth) {
        return callback?.({ success: false, error: auth.error });
      }
      const { roomId, room } = auth;

      clearRoomDisconnectTimers(room);
      io.to(`room_${roomId}`).emit('room:closed', {
        reason:
          room.status === 'FINISHED'
            ? 'A partida terminou e o Host encerrou a sala. Obrigado por jogar!'
            : 'A sala foi cancelada pelo Host.',
      });
      for (const playerSocketId of room.players.keys()) {
        removeSocketRoom(playerSocketId, roomId);
      }
      rooms.delete(roomId);
      removeSocketRoom(socket.id, roomId);
      socket.leave(`room_${roomId}`);

      callback?.({ success: true });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:cancel_room'),
      });
    }
  });

  socket.on('host:kick_player', (rawPayload, callback) => {
    try {
      const validation = HostKickPlayerSchema.safeParse(rawPayload ?? {});
      if (!validation.success) {
        return callback?.({
          success: false,
          error:
            validation.error.issues[0]?.message ||
            'Dados inválidos para expulsar jogador.',
        });
      }

      const roomId = validation.data.roomId.toUpperCase();
      const { hostToken, playerId } = validation.data;

      const room = rooms.get(roomId);
      if (!room || !safeTokenEquals(room.hostToken, hostToken)) {
        return callback?.({
          success: false,
          error: 'Apenas o Host pode expulsar jogadores.',
        });
      }

      if (room.status !== 'LOBBY') {
        return callback?.({
          success: false,
          error:
            'Jogadores só podem ser removidos durante a fase de espera (Lobby).',
        });
      }

      const found = room.getPlayerByUuid(playerId);
      if (!found) {
        return callback?.({
          success: false,
          error: 'Jogador não encontrado na sala.',
        });
      }

      const { player, socketId } = found;
      room.kickPlayer(socketId);
      removeSocketRoom(socketId, roomId);

      io.to(socketId).emit('room:kicked', {
        reason: 'Você foi removido da sala pelo Host.',
      });

      const targetSocket = io.sockets.sockets.get(socketId);
      if (targetSocket) {
        targetSocket.leave(`room_${roomId}`);
      }

      io.to(`room_${roomId}`).emit('room:player_left', {
        player: room.toLobbyPlayer(player),
        summary: room.getLobbyCounts(),
      });

      callback?.({
        success: true,
        summary: room.getLobbySummary(),
      });
    } catch (err) {
      callback?.({
        success: false,
        error: toClientErrorMessage(err, 'host:kick_player'),
      });
    }
  });
}
