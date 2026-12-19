import { signToken, type Role } from '../src/common/auth.js';

const roles: Role[] = ['candidate', 'reviewer', 'admin', 'department', 'ops', 'hub'];
const role = process.argv[2] as Role | undefined;

if (!role || !roles.includes(role)) {
  console.error(`usage: npm run token -- <${roles.join('|')}> [subject]`);
  process.exit(1);
}

const subject = process.argv[3] ?? `demo-${role}`;
const secret = process.env.JWT_SECRET ?? 'dev-only-not-a-real-secret';
console.log(signToken({ sub: subject, role }, secret, 7 * 86400));
