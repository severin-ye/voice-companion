import { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { LocalVoiceCuePlayer, type VoiceCueSettings } from "../lib/voice-cue.js";

export function CuePreview({ settings, sleepMode, disabled }: {
  settings: VoiceCueSettings; sleepMode: boolean; disabled: boolean;
}) {
  const cleanup = useRef<(() => void) | undefined>(undefined);
  const [status, setStatus] = useState("");
  useEffect(() => () => cleanup.current?.(), []);
  useEffect(() => { if (disabled) cleanup.current?.(); }, [disabled]);

  async function preview(kind: "ready" | "end" | "quick" | "deep", label: string) {
    cleanup.current?.();
    const context = new AudioContext();
    const player = new LocalVoiceCuePlayer(settings, undefined, undefined, undefined, { reason: "settings-preview" });
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      player.stop(0);
      void context.close();
    };
    cleanup.current = stop;
    setStatus(`正在试听${label}（${sleepMode ? "睡前" : "普通"}音量）`);
    try {
      await context.resume();
      await player.preload(context);
      if (stopped) return;
      if (kind === "ready" || kind === "end") player.play(context, kind, sleepMode);
      else player.startSearchLoop(context, "settings-preview", kind, sleepMode);
      timer = setTimeout(() => {
        stop();
        setStatus("试听结束。若仍听不到，请告知试听种类和时间，以便核对日志。");
      }, 3200);
    } catch {
      if (!stopped) setStatus("试听失败，详情已记录到本机诊断日志。");
      stop();
    }
  }

  return <article className="setting-card"><div><strong>试听提示音</strong>
    <p>{disabled ? "结束通话后可试听。" : "使用当前音量和睡前设置；试听不打开麦克风。"}</p>
    <p role="status">{status}</p>
    <div className="cue-preview-actions">
      {([ ["ready", "可以开口"], ["end", "说话结束"], ["quick", "快速搜索"], ["deep", "深度阅读"] ] as const).map(([kind, label]) =>
        <button type="button" key={kind} className="cue-preview-button" aria-label={`试听${label}提示音`} disabled={disabled || !settings.enabled || (kind === "ready" ? !settings.readyEnabled : kind === "end" ? !settings.endEnabled : !settings.searchEnabled)} onClick={() => void preview(kind, label)}><Play size={15} aria-hidden="true" />{label}</button>)}
    </div>
  </div></article>;
}
