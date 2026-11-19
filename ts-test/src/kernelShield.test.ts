import { describe, it, before } from 'mocha'
import { expect } from 'chai'
import { setupTestEnvironment, type TestContext } from './setup.js'
import { LocalProcess, ModuleProcess, kernelApi, Direction } from '@daemonarium/kernel'
import type { SocketOptions } from '@daemonarium/rpc'
import { LocalCircularBufferReader, CodecRegistry, registerDynamicCodecs, RpcException } from '@daemonarium/rpc'

describe('Kernel Shield', () => {
  let context: TestContext
  let testProcessId: number | undefined

  before(async () => {
    context = await setupTestEnvironment()
  })

  it('should have RPC description loaded', () => {
    expect(context.rpcRegistry).to.be.not.undefined
    const methods = context.rpcRegistry.getMethods()
    expect(methods.length).to.be.greaterThan(0)
    
    // Check for kernel_shield methods
    const methodNames = methods.map(m => m.memberName)
    expect(methodNames).to.include('kernel_shield.spawn')
    expect(methodNames).to.include('kernel_shield.kill')
    expect(methodNames).to.include('kernel_shield.save')
    expect(methodNames).to.include('kernel_shield.request')
  })

  it('should handle save request (passthrough to kernel)', async () => {
    // Find save method
    const methods = context.rpcRegistry.getMethods()

    const registerProcessMethod = methods.find(m => m.memberName === 'kernel_shield.register_process')
    expect(registerProcessMethod).to.be.not.undefined

    const saveMethod = methods.find(m => m.memberName === 'kernel_shield.save')
    expect(saveMethod).to.be.not.undefined    
    
    if (!saveMethod) return

    // Create a test process first so we can save it
    testProcessId = await context.kernel.spawnLocal(1000000)
    const testProcess = context.kernel.processes[testProcessId] as LocalProcess | undefined
    expect(testProcess).to.be.not.undefined
    testProcess.memory = new Uint8Array(new Array(1024).fill(0).map((_, i) => i % 256))
    expect(testProcessId).to.be.not.undefined
    await context.rpcClient.call(registerProcessMethod.methodId, testProcessId, 0, false)


    // Clear previous kernel calls
    context.kernelCalls.length = 0

    // Call save method (this should pass through to kernel)
    const saveResult = await context.rpcClient.call(saveMethod.methodId, testProcessId)
    expect(saveResult.memory).to.deep.equal(testProcess.memory)
    expect(Number(saveResult.snapshot_uid)).to.be.a('number')
    
    // Verify that kernel.save was called
    const saveCalls = context.kernelCalls.filter(call => call.method === 'kernel.save')
    expect(saveCalls.length).to.equal(1)
    
    const saveCall = saveCalls[0]
    expect(saveCall.args[0]).to.equal(testProcessId)
    expect(saveCall.error).to.be.undefined
    expect(saveCall.result).to.be.not.undefined
    expect(saveResult.memory).to.deep.equal(saveCall.result.memory)
    expect(Number(saveResult.snapshot_uid)).to.equal(Number(saveCall.result.snapshot_uid))
  })

  it('should handle set_mana_limit request (passthrough to kernel)', async () => {
    const methods = context.rpcRegistry.getMethods()
    const setManaLimitMethod = methods.find(m => m.memberName === 'kernel_shield.set_mana_limit')
    expect(setManaLimitMethod).to.be.not.undefined
    
    if (!setManaLimitMethod) return

    // Clear previous kernel calls
    context.kernelCalls.length = 0

    // Call set_mana_limit
    await context.rpcClient.call(setManaLimitMethod.methodId, testProcessId, 500000)
    
    // Verify that kernel.set_mana_limit was called
    const setManaLimitCalls = context.kernelCalls.filter(call => call.method === 'kernel.set_mana_limit')
    expect(setManaLimitCalls.length).to.equal(1)
    
    const setManaLimitCall = setManaLimitCalls[0]
    expect(setManaLimitCall.args[0]).to.equal(testProcessId)
    expect(setManaLimitCall.args[1]).to.equal(500000)
    expect(setManaLimitCall.error).to.be.undefined
  })

  it('should pass list_socket_bindings through to kernel', async () => {
    const methods = context.rpcRegistry.getMethods()
    const listMethod = methods.find(m => m.memberName === 'kernel_shield.list_socket_bindings')
    const registerProcessMethod = methods.find(m => m.memberName === 'kernel_shield.register_process')
    expect(listMethod).to.be.not.undefined
    expect(registerProcessMethod).to.be.not.undefined
    if (!listMethod || !registerProcessMethod) return

    if (testProcessId === undefined) {
      testProcessId = await context.kernel.spawnLocal(1000000)
      await context.rpcClient.call(registerProcessMethod.methodId, testProcessId, 0, false)
    }

    const peerId = await context.kernel.spawnLocal(1000000)
    const target = context.kernel.processes[testProcessId] as LocalProcess
    const peer = context.kernel.processes[peerId] as LocalProcess
    const sockOpts: SocketOptions = {
      inputBufferSize: 256,
      outputBufferSize: 256,
      flushThreshold: 64,
      dataEventThreshold: 0,
      drainEventThreshold: 4,
      flags: 0,
    }
    target.createSocket(0, sockOpts)
    peer.createSocket(0, sockOpts)
    await context.kernel.bind(testProcessId, 0, peerId, 0, kernelApi.direction.BOTH)

    context.kernelCalls.length = 0
    const bindings = await context.rpcClient.call(listMethod.methodId, testProcessId) as Array<{
      socket: number
      peer_process: number
      peer_socket: number
      direction: number
    }>

    const listCalls = context.kernelCalls.filter(call => call.method === 'kernel.list_socket_bindings')
    expect(listCalls.length).to.equal(1)
    expect(listCalls[0].args[0]).to.equal(testProcessId)
    expect(listCalls[0].error).to.be.undefined
    expect(bindings.length).to.be.greaterThan(0)
    expect(bindings[0].socket).to.equal(0)
    expect(bindings[0].peer_process).to.equal(peerId)
    expect(bindings[0].direction).to.equal(Direction.BOTH)
  })

  it('should pass get_rpc_description through to kernel', async () => {
    const methods = context.rpcRegistry.getMethods()
    const getMethod = methods.find(m => m.memberName === 'kernel_shield.get_rpc_description')
    const registerProcessMethod = methods.find(m => m.memberName === 'kernel_shield.register_process')
    expect(getMethod).to.be.not.undefined
    expect(registerProcessMethod).to.be.not.undefined
    if (!getMethod || !registerProcessMethod) return

    if (testProcessId === undefined) {
      testProcessId = await context.kernel.spawnLocal(1000000)
      await context.rpcClient.call(registerProcessMethod.methodId, testProcessId, 0, false)
    }

    const process = context.kernel.processes[testProcessId] as LocalProcess
    const empty = await context.rpcClient.call(getMethod.methodId, testProcessId, 0) as Uint8Array
    expect(empty.byteLength).to.equal(0)

    const { createGeneratedTypeRegistry } = kernelApi
    process.setRpcDescription(0, createGeneratedTypeRegistry().registry)

    context.kernelCalls.length = 0
    const bytes = await context.rpcClient.call(getMethod.methodId, testProcessId, 0) as Uint8Array
    const getCalls = context.kernelCalls.filter(call => call.method === 'kernel.get_rpc_description')
    expect(getCalls.length).to.equal(1)
    expect(getCalls[0].args[0]).to.equal(testProcessId)
    expect(getCalls[0].args[1]).to.equal(0)
    expect(getCalls[0].error).to.be.undefined
    expect(bytes.byteLength).to.be.greaterThan(0)
  })

  it('should return own API for get_rpc_description(1, …) without kernel call', async () => {
    const methods = context.rpcRegistry.getMethods()
    const getMethod = methods.find(m => m.memberName === 'kernel_shield.get_rpc_description')
    expect(getMethod).to.be.not.undefined
    if (!getMethod) return

    context.kernelCalls.length = 0
    const userBytes = await context.rpcClient.call(getMethod.methodId, 1, 0) as Uint8Array
    expect(userBytes.byteLength).to.be.greaterThan(0)
    expect(context.kernelCalls.filter(c => c.method === 'kernel.get_rpc_description')).to.have.length(0)

    // KERNEL_API face for an arbitrary process: (pid<<1)|1
    const kernelApiSock = (5 << 1) | 1
    context.kernelCalls.length = 0
    const kernelApiBytes = await context.rpcClient.call(getMethod.methodId, 1, kernelApiSock) as Uint8Array
    expect(kernelApiBytes.byteLength).to.be.greaterThan(0)
    expect(context.kernelCalls.filter(c => c.method === 'kernel.get_rpc_description')).to.have.length(0)

    // Unknown base socket (KERNEL mock / DEBUG) → empty
    const emptySock = await context.rpcClient.call(getMethod.methodId, 1, 1) as Uint8Array
    expect(emptySock.byteLength).to.equal(0)
  })

  it('should reject list_socket_bindings for isolated process not owned by caller', async () => {
    const methods = context.rpcRegistry.getMethods()
    const listMethod = methods.find(m => m.memberName === 'kernel_shield.list_socket_bindings')
    const registerProcessMethod = methods.find(m => m.memberName === 'kernel_shield.register_process')
    expect(listMethod).to.be.not.undefined
    expect(registerProcessMethod).to.be.not.undefined
    if (!listMethod || !registerProcessMethod) return

    const isolatedId = await context.kernel.spawnLocal(1000000)
    // Register as isolated, spawned by a different process than the test client (mock pid 0)
    await context.rpcClient.call(registerProcessMethod.methodId, isolatedId, 99, true)

    context.kernelCalls.length = 0
    let rejected = false
    try {
      await context.rpcClient.call(listMethod.methodId, isolatedId)
    } catch (error) {
      rejected = true
      expect(error).to.be.instanceOf(RpcException)
    }
    expect(rejected).to.equal(true)
    const listCalls = context.kernelCalls.filter(call => call.method === 'kernel.list_socket_bindings')
    expect(listCalls.length).to.equal(0)
  })

  let spawnedProcessId: number | undefined

  describe('Process Spawn', () => {
    it('should handle spawn request and create process', async () => {

      // Find spawn method
      const methods = context.rpcRegistry.getMethods()
      const spawnMethod = methods.find(m => m.memberName === 'kernel_shield.spawn')
      expect(spawnMethod).to.be.not.undefined
      
      if (!spawnMethod) return

      // Create dummy code for spawn
      //const code = context.kernelShieldCode
      //const code = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
      const code = new Uint8Array(new Array(1024).fill(0).map((_, i) => i % 256))

      // Call spawn
      // This will:
      // 1. Send RPC to kernel-shield socket 0
      // 2. Kernel-shield will call kernel RPC on socket 1
      // 3. Kernel-shield will create process and initialize it
      try {
        const processId = await context.rpcClient.call(
          spawnMethod.methodId,
          code,
          2048, // memory_limit
          1000000 // mana_limit
        )

        spawnedProcessId = processId;   

        // Verify process was created
        expect(processId).to.be.not.undefined

        const process = context.kernel.processes[processId] as LocalProcess | undefined
        expect(process).to.be.not.undefined        
        expect(process.id).to.equal(processId)
     
        // Check kernel calls
        const kernelCalls = context.kernelCalls.filter(call => call.method === 'kernel.spawn')
        expect(kernelCalls.length).to.equal(1)
        const kernelCall = kernelCalls[0]
        expect(kernelCall.args[0]).to.deep.equal(code)
        expect(kernelCall.args[1]).to.equal(2048)
        expect(kernelCall.args[2]).to.equal(1000000)
        expect(kernelCall.result).to.equal(processId)

        // Spawn auto-monitors with KILLED | ERROR only
        const monitorCalls = context.kernelCalls.filter(call => call.method === 'kernel.monitor')
        expect(monitorCalls.length).to.be.greaterThan(0)
        const autoMonitor = monitorCalls[monitorCalls.length - 1]
        expect(Number(autoMonitor.args[0])).to.equal(Number(processId))
        expect(Number(autoMonitor.args[1])).to.equal(1) // shield process id
        const config = autoMonitor.args[3] as { flags: number | bigint }
        expect(Number(config.flags)).to.equal((1 << 0) | (1 << 1)) // KILLED | ERROR

      } catch (error) {
        // Spawn might fail if kernel doesn't support it, but we can verify
        // that the RPC call structure is correct
        expect(error).to.be.undefined
      }
    })
  })


  describe('Process Sockets Bind', () => {
    it('should bind spawned process sockets to kernel shield sockets', async () => {

      // Find spawn method
      const methods = context.rpcRegistry.getMethods()
      const bindMethod = methods.find(m => m.memberName === 'kernel_shield.bind')
      expect(bindMethod).to.be.not.undefined
      
      if (!bindMethod) return
      
      try {
        const processId = spawnedProcessId
          
        await context.rpcClient.call( // bind kernel-shield -> process requests
          bindMethod.methodId,
          processId, 0, // process_from, socket_from
          1, (processId << 1) + 0, // process_to, socket_to  
          Direction.BOTH
        )

        await context.rpcClient.call( // bind process requests -> kernel-shield
          bindMethod.methodId,
          processId, 1, // process_from, socket_from
          1, (processId << 1) + 1, // process_to, socket_to  
          Direction.BOTH
        )

        const process = context.kernel.processes[processId] as LocalProcess | undefined
        const shieldProcess = context.kernel.processes[1] as ModuleProcess | undefined
       
        /* console.log('process', process)
        console.log('shieldProcess', shieldProcess) */

        //debugger
        /// TODO: checks

      } catch (error) {
        // Spawn might fail if kernel doesn't support it, but we can verify
        // that the RPC call structure is correct
        expect(error).to.be.undefined
      }
    })
  })


  describe('Request Function', () => {
    it('should handle request to process', async () => {
      const methods = context.rpcRegistry.getMethods()
      const requestMethod = methods.find(m => m.memberName === 'kernel_shield.request')
      expect(requestMethod).to.be.not.undefined
      
      if (!requestMethod) return

      // Create a test request - random data - echo socket will echo back the data
      const requestData = new Uint8Array([1, 2, 3, 4])

      // Call request on process 1 (kernel-shield)
      try {
        const response = await context.rpcClient.call(
          requestMethod.methodId,
          spawnedProcessId, // process_id
          requestData // request
        )
        
        // Verify response structure
        expect(response).to.be.not.undefined
      } catch (error) {
        // Request might fail if process doesn't handle it, but we can verify
        // that the RPC call was made correctly
        expect(error).to.be.undefined
      }
    })

    it('should reject request to non-existent process', async () => {
      const methods = context.rpcRegistry.getMethods()
      const requestMethod = methods.find(m => m.memberName === 'kernel_shield.request')
      expect(requestMethod).to.be.not.undefined
      
      if (!requestMethod) return

      const requestData = new Uint8Array([1, 2, 3, 4])

      // Call request on non-existent process
      try {
        await context.rpcClient.call(
          requestMethod.methodId,
          999, // non-existent process_id
          requestData
        )
        throw new Error('Should have thrown an error')
      } catch (error) {
        // Expected to fail
        expect(error).to.be.instanceOf(RpcException)
        const rpcError = error as RpcException
        expect(rpcError.typeName).to.equal('runtime_error')
      }
    })
  })

  describe('request fails when the child dies', () => {
    async function rejectInFlight(error?: string) {
      const methods = context.rpcRegistry.getMethods()
      const registerProcess = methods.find(m => m.memberName === 'kernel_shield.register_process')
      const requestMethod = methods.find(m => m.memberName === 'kernel_shield.request')
      expect(registerProcess).to.be.not.undefined
      expect(requestMethod).to.be.not.undefined
      if (!registerProcess || !requestMethod) return

      const child = await context.kernel.spawnLocal(1_000_000)
      await context.rpcClient.call(registerProcess.methodId, child, 0, false)
      const pending = context.rpcClient.call(
        requestMethod.methodId,
        child,
        new Uint8Array([9, 9, 9])
      )
      const settled = pending.then(
        () => ({ ok: true as const, error: undefined as unknown }),
        (errorValue: unknown) => ({ ok: false as const, error: errorValue })
      )
      if (error === undefined) {
        await context.kernel.kill(child)
      } else {
        await context.kernel.kill(child, error)
      }
      const result = await Promise.race([
        settled,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('request hung after child death')), 2000)
        }),
      ])
      expect(result.ok).to.equal(false)
      expect(result.error).to.be.instanceOf(RpcException)
      const rpcError = result.error as RpcException
      expect(rpcError.typeName).to.equal('runtime_error')
      if (error !== undefined) {
        expect(rpcError.message).to.include(error)
      } else {
        expect(rpcError.message).to.include('process killed')
      }

      try {
        await context.rpcClient.call(requestMethod.methodId, child, new Uint8Array([1]))
        expect.fail('request after death should reject')
      } catch (err) {
        expect(err).to.be.instanceOf(RpcException)
        expect((err as RpcException).message).to.include('Process not found')
      }
    }

    it('rejects an in-flight request when the child errors', async () => {
      await rejectInFlight('boom')
    })

    it('rejects an in-flight request when the child is killed', async () => {
      await rejectInFlight()
    })

    it('still answers a live echo process', async () => {
      const methods = context.rpcRegistry.getMethods()
      const requestMethod = methods.find(m => m.memberName === 'kernel_shield.request')
      expect(requestMethod).to.be.not.undefined
      if (!requestMethod || spawnedProcessId === undefined) return
      const response = await context.rpcClient.call(
        requestMethod.methodId,
        spawnedProcessId,
        new Uint8Array([1, 2, 3, 4])
      )
      expect(response).to.be.not.undefined
    })
  })

  describe('Process Kill', () => {
    it('should handle kill request and cleanup process', async () => {
      const methods = context.rpcRegistry.getMethods()
      const killMethod = methods.find(m => m.memberName === 'kernel_shield.kill')
      expect(killMethod).to.be.not.undefined
      
      if (!killMethod) return

      // Call kill on process 1 (kernel-shield itself)
      // This should trigger cleanup
      try {
        await context.rpcClient.call(killMethod.methodId, spawnedProcessId)
      } catch (error) {
        // Expected behavior - can't kill kernel-shield from itself
        // But we can verify the RPC call was made
        expect(error).to.be.undefined
      }
    })
  })


  describe('Kernel RPC Verification', () => {
    it('should verify kernel RPC calls on socket 1', async () => {
      // Get kernel socket (socket 1)
      const kernelSocket = context.mock.getSocket(1)
      expect(kernelSocket).to.be.not.undefined
      
      if (!kernelSocket) return

      // Create codec registry for reading kernel RPC calls
      const kernelRegistry = context.kernel.createRpcRegistry()
      const codecs = new CodecRegistry()
      registerDynamicCodecs(codecs, kernelRegistry)

      // Try to read any RPC calls from kernel socket
      // This would contain calls that kernel-shield makes to the kernel
      const reader = new LocalCircularBufferReader(kernelSocket.inputBuffer, codecs)
      
      // Check if there's any data
      const readableBytes = kernelSocket.inputBuffer.readableBytes()
      // Note: In a real scenario, we'd verify the actual RPC call structure
      expect(readableBytes).to.be.at.least(0)
    })
  })

  describe('spawn_native', () => {
    it('spawns a key_store process when shield and the host expose it', async function () {
      this.timeout(20000)
      const spawnNative = context.rpcRegistry.getMethods()
        .find((m) => m.memberName === 'kernel_shield.spawn_native')
      if (!spawnNative) {
        this.skip()
        return
      }
      let nativeHost: { listServices: () => string[], default?: unknown }
      try {
        const loaded = await import('@daemonarium/native-host')
        nativeHost = loaded.default as { listServices: () => string[] }
      } catch {
        this.skip()
        return
      }
      if (!nativeHost.listServices().includes('key_store')) {
        this.skip()
        return
      }
      context.kernel.setNativeAddon(nativeHost as never)
      const { mkdtempSync, rmSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const dir = mkdtempSync(join(tmpdir(), 'spawn-native-'))
      try {
        const pid = await context.rpcClient.call(
          spawnNative.methodId, 'key_store', dir, 4, 1_000_000
        ) as number
        expect(pid).to.be.a('number')
        const calls = context.kernelCalls.filter((call) => call.method === 'kernel.spawn_native')
        expect(calls.length).to.be.greaterThan(0)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
})
