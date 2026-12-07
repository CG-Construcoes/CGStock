import { PrismaClient } from "@prisma/client"

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

// O Prisma dimensiona o pool por nº de CPUs (2×CPU+1). Na Hostinger o host reporta
// dezenas de CPUs e o pool passava do max_user_connections do MariaDB (75) — rajadas
// de queries estouravam com "too many connections" (500). Limita quando a URL não define.
function withPoolLimit(url: string | undefined) {
  if (!url || /[?&]connection_limit=/.test(url)) return url
  return `${url}${url.includes("?") ? "&" : "?"}connection_limit=10`
}

export const db = globalForPrisma.prisma ?? new PrismaClient({ datasourceUrl: withPoolLimit(process.env.DATABASE_URL) })

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db
