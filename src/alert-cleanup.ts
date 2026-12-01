import { DAY, WorkError } from "./domain.ts";
import type { Message } from "./domain.ts";
import type { Source } from "./source.ts";
import type { Store } from "./store.ts";

interface AlertMessages {
  deleteMessage(id: number): Promise<void>;
  markUnavailable(id: number, message: Message): Promise<void>;
}

// Only individual automatic alerts have an unambiguous, stable listing identity.
// Do not delete a result browser or a summary containing other live listings.
export class AlertCleanup {
  constructor(
    private store: Store,
    private source: Pick<Source, "detail">,
    private messages: AlertMessages,
  ) {}

  async checkOne(signal?: AbortSignal): Promise<boolean> {
    const now = this.store.now();
    if (
      (this.store.get<number>("settings", "alert-cleanup-backoff") ?? 0) > now
    )
      return false;
    const delivery = this.store.cleanupDelivery();
    if (!delivery) return false;
    const state = delivery.availabilityCheck ?? { next: now };
    delivery.availabilityCheck = state;
    state.next = now + 60 * 60_000;
    delete state.error;
    this.store.put("outbox", delivery.id, delivery);
    try {
      signal?.throwIfAborted();
      if (state.done === "marked") {
        await this.messages.markUnavailable(
          delivery.telegramId!,
          delivery.message,
        );
        state.compact = true;
        return true;
      }
      if (!state.missing) {
        try {
          await this.source.detail(delivery.intent!, signal);
          return true;
        } catch (error) {
          if (
            !(error instanceof WorkError) ||
            ![
              "source_http_404",
              "source_http_410",
              "listing_unavailable",
            ].includes(error.code)
          )
            throw error;
          state.missing = true;
          this.store.put("outbox", delivery.id, delivery);
        }
      }
      signal?.throwIfAborted();
      // Telegram only lets bots delete messages younger than 48 hours.
      if (this.store.now() - delivery.sentAt! < 2 * DAY - 60_000) {
        try {
          await this.messages.deleteMessage(delivery.telegramId!);
          state.done = "deleted";
        } catch (error) {
          if (
            !(error instanceof WorkError) ||
            error.code !== "telegram_http_400"
          )
            throw error;
          await this.messages.markUnavailable(
            delivery.telegramId!,
            delivery.message,
          );
          state.done = "marked";
          state.compact = true;
        }
      } else {
        await this.messages.markUnavailable(
          delivery.telegramId!,
          delivery.message,
        );
        state.done = "marked";
        state.compact = true;
      }
    } catch (error) {
      if (error instanceof WorkError && error.retryAt && error.retryAt > now)
        this.store.put("settings", "alert-cleanup-backoff", error.retryAt);
      state.error = error instanceof WorkError ? error.code : "cleanup_failed";
      state.next = Math.max(
        state.next,
        error instanceof WorkError ? (error.retryAt ?? 0) : 0,
      );
      // A manually removed message cannot be edited. Other failures stay retryable.
      if (
        state.missing &&
        error instanceof WorkError &&
        error.code === "telegram_http_400"
      )
        state.done = "uneditable";
    } finally {
      this.store.put("outbox", delivery.id, delivery);
    }
    return true;
  }
}
