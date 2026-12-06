import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { z } from 'zod'
import { reservedBotId } from '../../db/system-bots.ts'
import { identifier } from '../input.ts'

export const accessConfig = z.strictObject({
  issuer: z.string().regex(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/),
  audience: z.string().min(1),
  grants: z.array(z.strictObject({
    subject: z.string().min(1),
    projectIds: z.array(identifier).min(1),
    permissions: z.array(z.enum(['reply', 'approve'])),
  })),
})

type AccessConfig = z.infer<typeof accessConfig>
type Grant = AccessConfig['grants'][number]

export type Principal =
  | { kind: 'local'; actor: 'local' }
  | { kind: 'remote'; actor: string; grant: Grant; expiresAt: number }

export type AccessVerifier = (token: string) => Promise<Principal | undefined>

export function cloudflareAccess(input: AccessConfig, keys?: JWTVerifyGetKey): AccessVerifier {
  const { issuer, audience, grants } = accessConfig.parse(input)
  const bySubject = new Map(grants.map((grant) => [grant.subject, grant]))
  if (bySubject.size !== grants.length) throw new Error('Duplicate Access subject')
  const jwks = keys ?? createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer))
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ['RS256'], issuer, audience, requiredClaims: ['exp', 'sub'],
      })
      const grant = payload.sub && bySubject.get(payload.sub)
      if (payload.type !== 'app' || !grant || !payload.exp) return undefined
      return { kind: 'remote', actor: `access:${grant.subject}`, grant, expiresAt: payload.exp * 1_000 }
    } catch {
      return undefined
    }
  }
}

export function canRead(principal: Principal, projectId: string) {
  return principal.kind === 'local' ||
    (!reservedBotId(projectId) && Date.now() < principal.expiresAt && principal.grant.projectIds.includes(projectId))
}

export function canAct(principal: Principal, projectId: string, permission: 'reply' | 'approve') {
  return principal.kind === 'local' ||
    (canRead(principal, projectId) && principal.grant.permissions.includes(permission))
}
