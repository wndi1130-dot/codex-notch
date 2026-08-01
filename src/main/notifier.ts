import { Notification } from "electron";
import type { NotchSnapshot, RateLimitView } from "../shared/contracts";

interface PreviousRate {
  remainingPercent: number;
  resetsAt: number | null;
}

export class NotchNotifier {
  readonly #openThread: (threadId: string) => void;
  readonly #rates = new Map<string, PreviousRate>();
  readonly #resetTimers = new Map<string, NodeJS.Timeout>();
  readonly #attentionIds = new Set<string>();
  #initialized = false;

  constructor(openThread: (threadId: string) => void) {
    this.#openThread = openThread;
  }

  handle(snapshot: NotchSnapshot): void {
    this.#handleAttention(snapshot);
    for (const rate of snapshot.rateLimits) this.#handleRate(rate);
    this.#initialized = true;
  }

  dispose(): void {
    for (const timer of this.#resetTimers.values()) clearTimeout(timer);
    this.#resetTimers.clear();
  }

  #handleAttention(snapshot: NotchSnapshot): void {
    const attention = snapshot.attention;
    if (!attention || this.#attentionIds.has(attention.id)) return;
    this.#attentionIds.add(attention.id);
    const notification = new Notification({
      title: attention.label,
      body:
        attention.detail ??
        (attention.openThreadId
          ? "Codex에서 응답이 필요합니다. 클릭하면 작업을 엽니다."
          : "외부 Codex 세션에서 응답이 필요합니다. 노치에서 로컬 미리보기를 확인하세요."),
      silent: false,
    });
    if (attention.openThreadId) {
      notification.on("click", () => this.#openThread(attention.openThreadId!));
    }
    notification.show();
  }

  #handleRate(rate: RateLimitView): void {
    const previous = this.#rates.get(rate.id);
    if (this.#initialized && previous) {
      if (previous.remainingPercent > 20 && rate.remainingPercent <= 20) {
        this.#showRateNotification(rate, "20% 남음");
      }
      if (previous.remainingPercent > 10 && rate.remainingPercent <= 10) {
        this.#showRateNotification(rate, "10% 남음");
      }
      if (previous.remainingPercent < 50 && rate.remainingPercent >= 90) {
        this.#showRateNotification(rate, "한도 충전 완료");
      }
    }
    this.#rates.set(rate.id, {
      remainingPercent: rate.remainingPercent,
      resetsAt: rate.resetsAt,
    });
    this.#scheduleReset(rate);
  }

  #scheduleReset(rate: RateLimitView): void {
    const existing = this.#resetTimers.get(rate.id);
    if (existing) clearTimeout(existing);
    if (!rate.resetsAt) return;
    const delay = rate.resetsAt - Date.now();
    if (delay <= 0 || delay > 7 * 24 * 60 * 60 * 1_000) return;
    const timer = setTimeout(() => {
      this.#resetTimers.delete(rate.id);
      new Notification({
        title: "Codex 한도 충전 완료",
        body: `${rate.label} 한도를 다시 사용할 수 있습니다.`,
      }).show();
    }, delay);
    this.#resetTimers.set(rate.id, timer);
  }

  #showRateNotification(rate: RateLimitView, message: string): void {
    new Notification({
      title: `Codex · ${message}`,
      body: `${rate.label}: ${Math.round(rate.remainingPercent)}% 남음`,
    }).show();
  }
}
