import { Router, type Request, type Response } from 'express';
import cors from 'cors';

export const apiRouter = Router();

apiRouter.get('/health', cors(), (_req: Request, res: Response) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.json({
    status: 'online',
    timestamp: new Date().toISOString(),
  });
});
