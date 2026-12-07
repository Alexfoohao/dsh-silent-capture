// 起测试页并保持住，让 e2e 测试从另一个进程连过来。
import { startFixture } from './fixture-server.mjs'

const f = await startFixture(0)
console.log(f.url)
