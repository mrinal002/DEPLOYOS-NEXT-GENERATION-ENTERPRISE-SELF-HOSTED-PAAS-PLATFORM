// Downloads the temporary Redis binary used by integration tests, so the first test run is not slow.
import { RedisBinary } from 'redis-memory-server';
console.log(await RedisBinary.getPath());
