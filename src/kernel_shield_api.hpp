#pragma once

#include <vector>
#include <cstdint>

#include <waos/kernel_shield.hpp>

namespace waos {

  struct range {
    binary gt_key;
    bool gt_inclusive;
    binary lt_key;
    bool lt_inclusive;
    size_t limit;
    range() {}
  };

  struct kernel_shield_request_context_type {
    kernel::process_id process_id;
  };

  extern kernel_shield_request_context_type kernel_shield_request_context;

  extern kernel_shield kernel_shield_api;

}
