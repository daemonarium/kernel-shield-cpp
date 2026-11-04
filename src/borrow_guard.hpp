#pragma once

#include <cstdint>
#include <utility>

#include "kernel_client.hpp"

namespace waos {

  // Adds this process as a borrower on construct and removes it on destroy.
  // The kernel RPC is fired and not awaited: a destructor cannot co_await.
  // The rpc client keeps the promise until the kernel answers.
  // Callers must not stack two guards for the same (buffer, process).
  class borrow_guard {
    public:
      borrow_guard(std::uint32_t buffer_id, std::uint32_t process_id)
        : id_(buffer_id), pid_(process_id), active_(true) {
        kernel_client::kernel_rpc->buffer_add_borrower(id_, pid_);
      }

      ~borrow_guard() {
        release();
      }

      borrow_guard(const borrow_guard&) = delete;
      borrow_guard& operator=(const borrow_guard&) = delete;

      borrow_guard(borrow_guard&& other) noexcept
        : id_(other.id_), pid_(other.pid_), active_(other.active_) {
        other.active_ = false;
      }

      borrow_guard& operator=(borrow_guard&& other) noexcept {
        if(this != &other) {
          release();
          id_ = other.id_;
          pid_ = other.pid_;
          active_ = other.active_;
          other.active_ = false;
        }
        return *this;
      }

      std::uint32_t id() const { return id_; }

    private:
      void release() {
        if(!active_) {
          return;
        }
        active_ = false;
        kernel_client::kernel_rpc->buffer_remove_borrower(id_, pid_);
      }

      std::uint32_t id_ = 0;
      std::uint32_t pid_ = 0;
      bool active_ = false;
  };

}
