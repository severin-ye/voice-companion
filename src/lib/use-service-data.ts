import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Health, type MemoryItem, type Message } from "./api.js";
import { recoverService } from "./service-recovery.js";
import { createLocalDataSnapshot } from "./local-data-snapshot.js";
import { mergeConversationHistory } from "./conversation-history.js";
const localDataSnapshot = createLocalDataSnapshot(typeof window === "undefined" ? undefined : window.localStorage);
export function useServiceData(setError: (message: string) => void) {
  const initialLocalData = useRef(localDataSnapshot.load());
  const [health, setHealth] = useState<Health>();
  const [serviceStatus, setServiceStatus] = useState<"connecting" | "online" | "offline">("connecting");
  const [messages, setMessages] = useState<Message[]>(initialLocalData.current.turns);
  const [memories, setMemories] = useState<MemoryItem[]>(initialLocalData.current.memories);
  const [historyTotal, setHistoryTotal] = useState(initialLocalData.current.turns.length);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyBeforeId, setHistoryBeforeId] = useState<number>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const connectedOnce = useRef(false);
  const refreshHealth = useCallback(async () => {
    try {
      setHealth(await api.health());
      setServiceStatus("online");
      setError("");
    } catch (cause) {
      setServiceStatus("offline");
      setHealth(undefined);
      setError(cause instanceof Error ? cause.message : "无法连接核心服务，请通过一键启动网页版重新打开。");
    }
  }, []);

  const refreshMemories = useCallback(async () => {
    try {
      const result = await api.memories();
      setMemories(result.memories);
      localDataSnapshot.saveMemories(result.memories, health?.instance.dataIdentity);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取记忆");
    }
  }, [health?.instance.dataIdentity]);

  useEffect(() => {
    const stopRecovery = recoverService({
      load: async () => {
        const [nextHealth, history, memoryResult] = await Promise.all([
          api.health(),
          api.history({ limit: 200 }),
          api.memories().catch(() => undefined),
        ]);
        if (nextHealth.instance.dataIdentity !== history.dataIdentity) {
          throw new Error("服务数据身份校验失败，已拒绝载入可能错误的数据库");
        }
        const snapshot = localDataSnapshot.load();
        if (snapshot.dataIdentity
          && snapshot.dataIdentity !== history.dataIdentity
          && (snapshot.turns.length > 0 || snapshot.memories.length > 0)) {
          throw new Error("服务连接到了另一份数据，已保留原有历史并拒绝显示空数据库");
        }
        return { nextHealth, turns: history.turns, memoryResult };
      },
      onConnected: ({ nextHealth, turns, memoryResult }) => {
        const wasConnected = connectedOnce.current;
        setHealth(nextHealth);
        setMessages((current) => {
          if (!wasConnected) return turns;
          return mergeConversationHistory(current, turns);
        });
        connectedOnce.current = true;
        setHistoryTotal(nextHealth.instance.turnCount);
        if (!wasConnected) {
          setHistoryHasMore(turns.length < nextHealth.instance.turnCount);
          setHistoryBeforeId(typeof turns[0]?.id === "number" ? turns[0].id : undefined);
        }
        localDataSnapshot.saveHistory(turns, nextHealth.instance.dataIdentity);
        if (memoryResult) {
          setMemories(memoryResult.memories);
          localDataSnapshot.saveMemories(memoryResult.memories, nextHealth.instance.dataIdentity);
        }
        setServiceStatus("online");
        setError("");
      },
      onDisconnected: (cause) => {
        setHealth(undefined);
        setServiceStatus("offline");
        setError(cause instanceof Error && /配对|访问|来源/.test(cause.message) ? cause.message : "核心服务未启动；历史和记忆仍保存在本机，服务恢复后会自动载入。");
      },
      pollMs: 10_000,
    });
    return () => {
      stopRecovery();
    };
  }, []);

  useEffect(() => {
    if (serviceStatus !== "online" || !health?.instance.dataIdentity) return;
    localDataSnapshot.saveHistory(messages, health.instance.dataIdentity);
  }, [health?.instance.dataIdentity, messages, serviceStatus]);

  const loadOlderHistory = useCallback(async () => {
    if (!historyHasMore || historyLoading || historyBeforeId === undefined) return;
    setHistoryLoading(true);
    try {
      const result = await api.history({ limit: 200, beforeId: historyBeforeId });
      if (result.dataIdentity !== health?.instance.dataIdentity) {
        throw new Error("历史记录来自另一个数据实例，已停止载入");
      }
      setMessages((current) => {
        const known = new Set(current.map((item) => item.id));
        return [...result.turns.filter((item) => !known.has(item.id)), ...current];
      });
      setHistoryTotal(result.total);
      setHistoryHasMore(result.hasMore);
      setHistoryBeforeId(result.nextBeforeId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法载入更早的历史");
    } finally {
      setHistoryLoading(false);
    }
  }, [health?.instance.dataIdentity, historyBeforeId, historyHasMore, historyLoading]);

  return { health, serviceStatus, messages, setMessages, memories, setMemories,
    historyTotal, historyHasMore, historyLoading, loadOlderHistory, refreshHealth, refreshMemories };
}
