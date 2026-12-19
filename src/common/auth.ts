import type { NextFunction, Request, RequestHandler, Response } from 'express';
import jwt from 'jsonwebtoken';

export type Role = 'candidate' | 'reviewer' | 'admin' | 'department' | 'ops' | 'hub';

export interface AuthClaims {
  sub: string;
  role: Role;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthClaims;
    }
  }
}

const ROLES: Role[] = ['candidate', 'reviewer', 'admin', 'department', 'ops', 'hub'];

export function signToken(claims: AuthClaims, secret: string, expiresInSeconds = 86400): string {
  return jwt.sign({ sub: claims.sub, role: claims.role }, secret, { expiresIn: expiresInSeconds });
}

export function verifyToken(token: string, secret: string): AuthClaims {
  const decoded = jwt.verify(token, secret);
  if (typeof decoded === 'string' || typeof decoded.sub !== 'string') {
    throw new Error('bad token');
  }
  const role = decoded.role as Role;
  if (!ROLES.includes(role)) {
    throw new Error('bad role');
  }
  return { sub: decoded.sub, role };
}

export function authenticate(secret: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.header('authorization');
    if (!header?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'missing token' });
      return;
    }
    try {
      req.auth = verifyToken(header.slice(7), secret);
      next();
    } catch {
      res.status(401).json({ error: 'invalid token' });
    }
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || !roles.includes(req.auth.role)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    next();
  };
}

export function requireSelfOrRole(param: string, ...roles: Role[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: 'missing token' });
      return;
    }
    if (roles.includes(auth.role) || (auth.role === 'candidate' && auth.sub === req.params[param])) {
      next();
      return;
    }
    res.status(403).json({ error: 'forbidden' });
  };
}
