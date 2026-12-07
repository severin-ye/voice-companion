#ifndef RUNNER_AGENT_SECURITY_H_
#define RUNNER_AGENT_SECURITY_H_

#include <string>
#include <vector>

namespace sumoer {
bool IsBackgroundLaunch(const std::vector<std::wstring>& arguments);

// Creates only the final "agent" directory. Its parent must already exist.
// Returns false on unsafe paths, links, foreign ownership or any ACL failure.
// Existing contents must be at most 32 ordinary files owned by this user;
// nested directories and hard links are refused before ACL propagation.
// This protects against other users, not an administrator controlling this OS.
bool ProtectAgentDirectory(const std::wstring& path);
}  // namespace sumoer

#endif  // RUNNER_AGENT_SECURITY_H_
