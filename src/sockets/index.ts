import type { Server } from 'socket.io';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from '../types/game.js';
import {
  rooms,
  socketToRoom,
  disconnectTimers,
  hostDisconnectTimers,
} from '../state.js';
import { clearRoomDisconnectTimers } from '../utils/roomUtils.js';
import { getSocketClientIp } from '../utils/security.js';
import { registerHostEvents } from './hostEvents.js';
import { registerPlayerEvents } from './playerEvents.js';

const MAX_CONNECTIONS_PER_IP = Math.max(
  1,
  Number(process.env.MAX_CONNECTIONS_PER_IP) || 150,
);
const ipConnectionCounts = new Map<string, number>();

export function registerSocketHandlers(
  io: Server<ClientToServerEvents, ServerToClientEvents>,
): void {
  io.use((socket, next) => {
    const ip = getSocketClientIp(socket);
    const current = ipConnectionCounts.get(ip) ?? 0;
    if (current >= MAX_CONNECTIONS_PER_IP) {
      return next(new Error('Muitas conexões simultâneas deste endereço.'));
    }
    ipConnectionCounts.set(ip, current + 1);
    socket.data.clientIp = ip;
    next();
  });

  io.on('connection', (socket) => {
    let eventCount = 0;
    let lastReset = Date.now();
    socket.use((_event, next) => {
      const now = Date.now();
      if (now - lastReset > 1000) {
        eventCount = 0;
        lastReset = now;
      }
      eventCount++;
      if (eventCount > 30) {
        return next(new Error('Rate limit exceeded'));
      }
      next();
    });

    registerHostEvents(io, socket);
    registerPlayerEvents(io, socket);

    socket.on('disconnect', () => {
      const clientIp = socket.data.clientIp as string | undefined;
      if (clientIp) {
        const remaining = (ipConnectionCounts.get(clientIp) ?? 1) - 1;
        if (remaining <= 0) {
          ipConnectionCounts.delete(clientIp);
        } else {
          ipConnectionCounts.set(clientIp, remaining);
        }
      }

      const roomIds = socketToRoom.get(socket.id);
      if (!roomIds) return;

      socketToRoom.delete(socket.id);

      for (const roomId of roomIds) {
        const room = rooms.get(roomId);
        if (!room) continue;

        if (socket.id === room.hostSocketId) {
          const existingHostTimer = hostDisconnectTimers.get(roomId);
          if (existingHostTimer) {
            clearTimeout(existingHostTimer);
          }

          const hostTimer = setTimeout(() => {
            hostDisconnectTimers.delete(roomId);
            if (!rooms.has(roomId)) return;

            if (room.hostSocketId === socket.id) {
              clearRoomDisconnectTimers(room);
              if (room.status !== 'FINISHED') {
                io.to(`room_${roomId}`).emit('room:closed', {
                  reason: 'O Host encerrou ou perdeu a conexão com a sala.',
                });
              }
              rooms.delete(roomId);
            }
          }, 180000);

          hostDisconnectTimers.set(roomId, hostTimer);
          continue;
        }

        const player = room.markPlayerDisconnected(socket.id);
        if (!player) continue;

        const playerId = player.id;
        const disconnectedSocketId = socket.id;

        const existingTimer = disconnectTimers.get(playerId);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }

        // Let the Host (and, in the lobby, the other players) know this player dropped
        const connectionTarget =
          room.status === 'LOBBY' ? `room_${roomId}` : room.hostSocketId;
        io.to(connectionTarget).emit('room:player_connection', {
          playerId,
          connected: false,
          summary: room.getLobbyCounts(),
        });

        if (room.status === 'LOBBY') {
          const timer = setTimeout(() => {
            disconnectTimers.delete(playerId);

            if (!rooms.has(roomId) || room.status !== 'LOBBY') return;

            const currentSocketId = room.getSocketIdByPlayerId(playerId);
            if (currentSocketId === disconnectedSocketId) {
              const { removedPlayer } = room.removeUser(disconnectedSocketId);
              if (removedPlayer) {
                io.to(`room_${roomId}`).emit('room:player_left', {
                  player: room.toLobbyPlayer(removedPlayer),
                  summary: room.getLobbyCounts(),
                });
              }
            }
          }, 60000);

          disconnectTimers.set(playerId, timer);
        } else if (room.status === 'QUESTION') {
          io.to(room.hostSocketId).emit('game:answer_progress', {
            totalAnswered: room.answeredCount,
            totalPlayers: room.getConnectedPlayerCount(),
            allAnswered: room.areAllActivePlayersAnswered(),
          });
        }
      }
    });
  });
}
