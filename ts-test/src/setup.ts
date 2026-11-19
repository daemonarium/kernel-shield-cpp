import { existsSync, statSync } from 'fs'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { dirname } from 'path'

import { Kernel, ModuleProcess, LocalProcess, Direction, kernelApi, watchRpcClient } from '@daemonarium/kernel'
import {
  SocketRpcClient,
  SocketRpcServer,
  TypeRegistry,
  TypeDescription,
  TypeKind,
  CodecRegistry,
  registerDynamicCodecs,
  deserializeTypeRegistry,
  LocalSocket,
} from '@daemonarium/rpc'
import type { SocketOptions } from '@daemonarium/rpc'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

export interface MockKernelCall {
  method: string
  args: any[]
  result?: any
  error?: Error
}

export interface TestContext {
  kernel: Kernel
  kernelShield: ModuleProcess
  kernelShieldCode: Uint8Array,
  mock: LocalProcess
  rpcClient: SocketRpcClient
  rpcRegistry: TypeRegistry
  kernelRpcServer: SocketRpcServer
  kernelCalls: MockKernelCall[]
}

/**
 * Set up test environment with Kernel, kernel-shield ModuleProcess, and mock LocalProcess
 */
export async function setupTestEnvironment(): Promise<TestContext> {
  // Create Kernel instance
  const kernel = new Kernel()

  // Load kernel-shield WASM
  const wasmCandidates = [
    join(__dirname, '../../build-web/kernel-shield.wasm'),
    join(__dirname, '../../../../../build-matrix-root-wasm/kernel-shield.wasm'),
  ].filter((path) => existsSync(path))
  if (wasmCandidates.length === 0) {
    throw new Error('kernel-shield.wasm not found')
  }
  wasmCandidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  const wasmPath = wasmCandidates[0]
  const wasmCode = await readFile(wasmPath)

  // Create kernel-shield ModuleProcess (process ID 1)
  const kernelShield = new ModuleProcess(kernel, 1, 2048, 1000000)
  await kernelShield.setModuleCode(wasmCode)
  await kernelShield.start()  

  // Manually add kernel-shield to kernel processes array
  if (kernel.processes.length <= 1) {
    kernel.processes.length = 2
  }
  kernel.processes[1] = kernelShield

  // Create LocalProcess mock (process ID 0). Slot 0 stays this host client
  // so watchRpcClient can monitor the shield.
  const mock = new LocalProcess(kernel, 0, 1000000)
  kernel.processes[0] = mock

  // Socket options
  const socketOptions: SocketOptions = {
    inputBufferSize: 65536,
    outputBufferSize: 65536,
    flushThreshold: 65536,
    dataEventThreshold: 0,
    drainEventThreshold: 4,
    flags: 0,
  }

  // Create sockets in mock for intercepting kernel-shield communication
  // Socket 0: USER - external requests to kernel-shield
  const mockSocket0 = mock.createSocket(0, socketOptions)
  // Socket 1: KERNEL - kernel communication
  const mockSocket1 = mock.createSocket(1, socketOptions)
  // Socket 2: DEBUG - debug messages
  mock.createSocket(2, socketOptions)
  // Socket 3: MONITOR - monitor events
  mock.createSocket(3, socketOptions)

  // Bind mock sockets to kernel-shield sockets
  // Mock socket 0 → kernel-shield socket 0 (USER)
  mock.bind(kernelShield, 0, 0, Direction.BOTH)
  // Mock socket 1 → kernel-shield socket 1 (KERNEL)
  //debugger
  mock.bind(kernelShield, 1, 1, Direction.BOTH)
  // Mock socket 2 → kernel-shield socket 2 (RESERVED)
  //mock.bind(kernelShield, 2, 2, Direction.BOTH)
  // Mock socket 3 → kernel-shield socket 3 (MONITOR)
  mock.bind(kernelShield, 3, 3, Direction.BOTH)

  // Get RPC description from kernel-shield (socket 0)
  const rpcDescriptionBytes = kernelShield.readRawRpcDescription(0)
  const rpcRegistry = deserializeTypeRegistry(rpcDescriptionBytes)
  rpcRegistry.assignMethodIds()

  // Set RPC description for mock socket 0
  mock.setRpcDescription(0, rpcRegistry)

  // Create codec registry
  const codecs = new CodecRegistry()
  registerDynamicCodecs(codecs, rpcRegistry)

  // Create SocketRpcClient for sending requests to kernel-shield
  // Use the socket we created earlier (mockSocket0 is already a LocalSocket)
  const rpcClient = new SocketRpcClient(
    mockSocket0, // LocalSocket
    rpcRegistry,
    codecs
  )
  mock.createSocket(4, socketOptions)
  await watchRpcClient(kernel, mock.id, 4, kernelShield.id, rpcClient)

  // Create mock kernel RPC server on socket 1
  const kernelCalls: MockKernelCall[] = []
  const kernelRegistryResult = kernelApi.createGeneratedTypeRegistry()
  const { registry: kernelRegistry, types: kernelTypes } = kernelRegistryResult

  // Set up mock implementations
  kernelTypes['kernel_spawn'].implementation = async (
    code: Uint8Array,
    memory_limit: number,
    mana_limit: number
  ): Promise<number> => {
    const call: MockKernelCall = {
      method: 'kernel.spawn',
      args: [code, memory_limit, mana_limit],
    }
    kernelCalls.push(call)
    //const processId = await kernel.spawn(code, memory_limit, mana_limit)
    const processId = await kernel.spawnLocal(mana_limit)
    const process = kernel.processes[processId] as LocalProcess | undefined
    // Create socket 0 for the spawned process: use SocketRpcServer with new message-channel protocol
    // (length | type_index | serialized_message). Minimal "echo" API: one function (binary -> binary).
    const requestFromShieldSocket = process.createSocket(0, {
      inputBufferSize: 1024,
      outputBufferSize: 1024,
      flushThreshold: 512,
      dataEventThreshold: 0,
      drainEventThreshold: 4,
      flags: 0,
    })
    const echoRegistry = new TypeRegistry()
    const binaryType = echoRegistry.getTypeByName('binary')
    if (!binaryType) throw new Error('built-in binary type missing')
    const echoFunc = TypeDescription.create({
      name: 'echo',
      kind: TypeKind.Function,
      members: [{ name: 'data', type: binaryType, annotations: [] }],
      item: binaryType,
    })
    echoFunc.implementation = (data: Uint8Array) => data
    const echoApi = TypeDescription.create({
      name: 'echo_api',
      kind: TypeKind.Object,
      members: [{ name: 'echo', type: echoFunc, annotations: [] }],
    })
    echoRegistry.registerType(echoFunc)
    echoRegistry.registerType(echoApi)
    echoRegistry.assignMethodIds()
    const echoCodecs = new CodecRegistry()
    registerDynamicCodecs(echoCodecs, echoRegistry)
    new SocketRpcServer(requestFromShieldSocket, echoRegistry, echoCodecs)

    const requestToShieldSocket = process.createSocket(1, {
      inputBufferSize: 1024,
      outputBufferSize: 1024,
      flushThreshold: 512,
      dataEventThreshold: 0,
      drainEventThreshold: 4,
      flags: 0,
    })

    call.result = processId
    return processId
  }

  kernelTypes['kernel_resurect'].implementation = async (
    code: Uint8Array,
    memory: Uint8Array,
    memory_limit: number,
    mana_limit: number
  ): Promise<number> => {
    const call: MockKernelCall = {
      method: 'kernel.resurect',
      args: [code, memory, memory_limit, mana_limit],
    }
    kernelCalls.push(call)
    const processId = await kernel.resurect(code, memory, memory_limit, mana_limit)
    call.result = processId
    return processId
  }

  kernelTypes['kernel_save'].implementation = async (
    id: number
  ): Promise<kernelApi.save_result> => {
    const call: MockKernelCall = {
      method: 'kernel.save',
      args: [id],
    }
    kernelCalls.push(call)
    try {
      const result = await kernel.save(id)
      call.result = result
      return result
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_kill'].implementation = async (
    id: number
  ): Promise<void> => {
    const call: MockKernelCall = {
      method: 'kernel.kill',
      args: [id],
    }
    kernelCalls.push(call)
    try {
      await kernel.kill(id)
      call.result = undefined
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_bind'].implementation = async (
    process_from: number,
    socket_from: number,
    process_to: number,
    socket_to: number,
    bindDirection: kernelApi.direction
  ): Promise<void> => {
    const call: MockKernelCall = {
      method: 'kernel.bind',
      args: [process_from, socket_from, process_to, socket_to, bindDirection],
    }
    kernelCalls.push(call)
    try {
      await kernel.bind(process_from, socket_from, process_to, socket_to, bindDirection as any)
      call.result = undefined
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_unbind'].implementation = async (
    process_from: number,
    socket_from: number,
    process_to: number,
    socket_to: number,
    unbindDirection: kernelApi.direction
  ): Promise<void> => {
    const call: MockKernelCall = {
      method: 'kernel.unbind',
      args: [process_from, socket_from, process_to, socket_to, unbindDirection],
    }
    kernelCalls.push(call)
    try {
      await kernel.unbind(process_from, socket_from, process_to, socket_to, unbindDirection as any)
      call.result = undefined
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_monitor'].implementation = async (
    target: number,
    monitor: number,
    monitor_socket: number,
    config: { flags: number }
  ): Promise<void> => {
    const call: MockKernelCall = {
      method: 'kernel.monitor',
      args: [target, monitor, monitor_socket, config],
    }
    kernelCalls.push(call)
    try {
      await kernel.monitor(target, monitor, monitor_socket, config)
      call.result = undefined
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_demonitor'].implementation = async (
    target: number,
    monitor: number,
    monitor_socket: number
  ): Promise<void> => {
    const call: MockKernelCall = {
      method: 'kernel.demonitor',
      args: [target, monitor, monitor_socket],
    }
    kernelCalls.push(call)
    try {
      await kernel.demonitor(target, monitor, monitor_socket)
      call.result = undefined
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_measure_mana'].implementation = async (
    process: number,
    new_mana: number
  ): Promise<number> => {
    const call: MockKernelCall = {
      method: 'kernel.measure_mana',
      args: [process, new_mana],
    }
    kernelCalls.push(call)
    try {
      const result = await kernel.measure_mana(process, new_mana)
      call.result = result
      return result
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_set_mana_limit'].implementation = async (
    process: number,
    mana_limit: number
  ): Promise<void> => {
    const call: MockKernelCall = {
      method: 'kernel.set_mana_limit',
      args: [process, mana_limit],
    }
    kernelCalls.push(call)
    try {
      await kernel.set_mana_limit(process, mana_limit)
      call.result = undefined
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  kernelTypes['kernel_list_socket_bindings'].implementation = async (
    process: number
  ): Promise<unknown> => {
    const call: MockKernelCall = {
      method: 'kernel.list_socket_bindings',
      args: [process],
    }
    kernelCalls.push(call)
    try {
      const result = await kernel.list_socket_bindings(process)
      call.result = result
      return result
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  const spawnNativeType = (kernelTypes as Record<string, { implementation?: unknown } | undefined>)['kernel_spawn_native']
  if (spawnNativeType) {
    spawnNativeType.implementation = async (
      service_type: string,
      data_dir: string,
      socket_count: number,
      mana_limit: number
    ): Promise<number> => {
      const call: MockKernelCall = {
        method: 'kernel.spawn_native',
        args: [service_type, data_dir, socket_count, mana_limit],
      }
      kernelCalls.push(call)
      const processId = await kernel.spawnNative(service_type, data_dir, socket_count, mana_limit)
      call.result = processId
      return processId
    }
  }

  kernelTypes['kernel_get_rpc_description'].implementation = async (
    process: number,
    socket: number
  ): Promise<Uint8Array> => {
    const call: MockKernelCall = {
      method: 'kernel.get_rpc_description',
      args: [process, socket],
    }
    kernelCalls.push(call)
    try {
      const result = await kernel.get_rpc_description(process, socket)
      call.result = result
      return result
    } catch (error) {
      call.error = error instanceof Error ? error : new Error(String(error))
      throw error
    }
  }

  const createBufferType = (kernelTypes as Record<string, { implementation?: unknown } | undefined>)['kernel_create_buffer']
  if (createBufferType) {
    createBufferType.implementation = async (backing: Uint8Array): Promise<number> => {
      const call: MockKernelCall = {
        method: 'kernel.create_buffer',
        args: [backing],
      }
      kernelCalls.push(call)
      const id = kernel.createBuffer(backing)
      call.result = id
      return id
    }
  }
  const destroyBufferType = (kernelTypes as Record<string, { implementation?: unknown } | undefined>)['kernel_destroy_buffer']
  if (destroyBufferType) {
    destroyBufferType.implementation = async (id: number): Promise<void> => {
      const call: MockKernelCall = {
        method: 'kernel.destroy_buffer',
        args: [id],
      }
      kernelCalls.push(call)
      await kernel.destroyBuffer(id)
    }
  }
  const addBorrowerType = (kernelTypes as Record<string, { implementation?: unknown } | undefined>)['kernel_buffer_add_borrower']
  if (addBorrowerType) {
    addBorrowerType.implementation = async (id: number, borrowerPid: number): Promise<void> => {
      const call: MockKernelCall = {
        method: 'kernel.buffer_add_borrower',
        args: [id, borrowerPid],
      }
      kernelCalls.push(call)
      await kernel.addBorrower(id, borrowerPid)
    }
  }
  const removeBorrowerType = (kernelTypes as Record<string, { implementation?: unknown } | undefined>)['kernel_buffer_remove_borrower']
  if (removeBorrowerType) {
    removeBorrowerType.implementation = async (id: number, borrowerPid: number): Promise<void> => {
      const call: MockKernelCall = {
        method: 'kernel.buffer_remove_borrower',
        args: [id, borrowerPid],
      }
      kernelCalls.push(call)
      await kernel.removeBorrower(id, borrowerPid)
    }
  }

  kernelRegistry.assignMethodIds()

  // Create codec registry for kernel RPC
  const kernelCodecs = new CodecRegistry()
  registerDynamicCodecs(kernelCodecs, kernelRegistry)

  // Create SocketRpcServer for handling kernel RPC calls on socket 1
  const kernelRpcServer = new SocketRpcServer(
    mockSocket1,
    kernelRegistry,
    kernelCodecs
  )

  return {
    kernel,
    kernelShield,
    mock,
    rpcClient,
    rpcRegistry,
    kernelRpcServer,
    kernelCalls,
    kernelShieldCode: wasmCode,
  }
}
