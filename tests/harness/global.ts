import { RedisMemoryServer } from 'redis-memory-server';
/** Tests need TEST_DATABASE_URL (a server where they may create databases). Redis is started here unless TEST_REDIS_URL is set. */
export default async function setup() {
  if (!process.env.TEST_DATABASE_URL)
    throw new Error('Set TEST_DATABASE_URL, for example postgresql://deployos@127.0.0.1:55432/postgres');
  if (process.env.TEST_REDIS_URL) return;
  const redis = new RedisMemoryServer();
  process.env.TEST_REDIS_URL = `redis://${await redis.getHost()}:${await redis.getPort()}`;
  return () => redis.stop();
}
