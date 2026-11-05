#include "kernel_client.hpp"
#include <socket/socket.h>
#include <utils/socket_handlers.hpp>

namespace waos {
  namespace kernel_client {

    std::shared_ptr<rpc_client_type> rpc_client;
    std::shared_ptr<waos::kernel_rpc<rpc_client_type*>> kernel_rpc;

    void start() {      
      struct socket_options socket_options = {
        // Kernel RPCs include create_buffer payloads. A 1024-byte ring wraps
        // during a busy boot and the framed stream desynchronizes.
        .input_buffer_size = 65536,
        .output_buffer_size = 65536,
        .flush_threshold = 65536,
        .data_event_threshold = 0,
        .drain_event_threshold = 4,
        .flags = 0,
      };
      std::uint32_t socket_id = 1;
      socket_open(socket_id, &socket_options);

      rpc_client = std::make_shared<rpc_client_type>(socket_id);
      rpc_client->register_basic_types(); /// TODO: register types from generated glue-code
      kernel_rpc = std::make_shared<waos::kernel_rpc<rpc_client_type*>>(rpc_client.get());

      // Register handler for socket 1
      auto client_ptr = rpc_client.get();
      socket_handlers::register_socket_handler(socket_id, [client_ptr]() {
        client_ptr->handle_data();
      });
    }
  }
}