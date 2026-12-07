cmake_minimum_required(VERSION 3.14)
project(sumoer_native_tests LANGUAGES CXX)
enable_testing()
add_executable(sumoer_agent_native_test
  sumoer_agent_native_test.cpp ../runner/agent_security.cpp)
target_compile_features(sumoer_agent_native_test PRIVATE cxx_std_17)
target_compile_definitions(sumoer_agent_native_test PRIVATE UNICODE _UNICODE NOMINMAX)
target_compile_options(sumoer_agent_native_test PRIVATE /W4 /WX /EHsc)
target_link_libraries(sumoer_agent_native_test PRIVATE advapi32)
add_test(NAME sumoer_agent_native_test COMMAND sumoer_agent_native_test
  "${CMAKE_CURRENT_BINARY_DIR}/isolated-agent-test")

# Optionally compile the affected runner units against an existing local SDK,
# without launching a window or creating a second Flutter controller.
if(SUMOER_FLUTTER_ENGINE_DIR)
  add_library(sumoer_agent_runner_compile OBJECT
    ../runner/main.cpp ../runner/flutter_window.cpp ../runner/win32_window.cpp
    ../runner/agent_security.cpp)
  target_compile_features(sumoer_agent_runner_compile PRIVATE cxx_std_17)
  target_compile_definitions(sumoer_agent_runner_compile PRIVATE
    UNICODE _UNICODE NOMINMAX _HAS_EXCEPTIONS=0)
  target_compile_options(sumoer_agent_runner_compile PRIVATE /W4 /WX /wd4100 /EHsc)
  target_include_directories(sumoer_agent_runner_compile PRIVATE
    "${SUMOER_FLUTTER_ENGINE_DIR}"
    "${SUMOER_FLUTTER_ENGINE_DIR}/cpp_client_wrapper/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/..")
endif()
