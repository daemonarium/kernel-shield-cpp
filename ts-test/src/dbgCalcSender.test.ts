import { expect } from 'chai'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Direction,
  Kernel,
  LocalProcess,
  ModuleProcess,
  monitor_flag,
} from '@daemonarium/kernel'
import {
  CodecRegistry,
  LocalSocket,
  SocketRpcClient,
  deserializeTypeRegistry,
  registerDynamicCodecs,
  type SocketOptions,
} from '@daemonarium/rpc'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MODULES = join(__dirname, '../../../../rpc/rpc-cpp/build-web/examples/modules')
const SOCKET_OPTS: SocketOptions = {
  inputBufferSize: 65536,
  outputBufferSize: 65536,
  flushThreshold: 4096,
  dataEventThreshold: 0,
  drainEventThreshold: 4,
  flags: 0,
}

describe('dbg_calc_sender peer death', () => {
  it('play rejects when the calculator is killed', async function () {
    this.timeout(20000)
    const calcPath = join(MODULES, 'dbg_calc.wasm')
    const senderPath = join(MODULES, 'dbg_calc_sender.wasm')
    if (!existsSync(calcPath) || !existsSync(senderPath)) {
      this.skip()
    }
    const kernel = new Kernel()
    const calcId = await kernel.spawn(await readFile(calcPath), 2048, 1_000_000)
    const senderId = await kernel.spawn(await readFile(senderPath), 2048, 1_000_000)
    const calc = kernel.processes[calcId] as ModuleProcess
    const sender = kernel.processes[senderId] as ModuleProcess
    await kernel.bind(senderId, 1, calcId, 0, Direction.BOTH)
    await kernel.monitor(calcId, senderId, 2, {
      flags: monitor_flag.KILLED | monitor_flag.ERROR,
    })

    const hostId = await kernel.spawnLocal(1_000_000)
    const host = kernel.processes[hostId] as LocalProcess
    const sock = host.createSocket(0, SOCKET_OPTS)
    await kernel.bind(hostId, 0, senderId, 0, Direction.BOTH)
    const registry = deserializeTypeRegistry(sender.readRawRpcDescription(0))
    registry.assignMethodIds()
    const codecs = new CodecRegistry()
    registerDynamicCodecs(codecs, registry)
    const client = new SocketRpcClient(sock as LocalSocket, registry, codecs)
    const play = registry.getMethods().find((method) => method.memberName.endsWith('play'))
    expect(play).to.be.ok
    if (!play) return

    calc.pausePump()
    const pending = client.call(play.methodId)
    const settled = pending.then(
      () => ({ ok: true as const, error: undefined as unknown }),
      (error: unknown) => ({ ok: false as const, error })
    )
    await new Promise((resolve) => setImmediate(resolve))
    await kernel.kill(calcId, 'boom')
    const result = await Promise.race([
      settled,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('play hung after calculator death')), 2000)
      }),
    ])
    expect(result.ok).to.equal(false)
    expect(String((result.error as Error).message)).to.include('boom')
    // rpc_error is committed before waos_fault. play() does not catch, so the
    // sender is the process that failed and the host already has the exception.
    expect(sender.isAlive).to.equal(false)
  })
})
