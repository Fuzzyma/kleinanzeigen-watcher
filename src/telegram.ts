import { WorkError } from "./domain.ts";
import type { Message } from "./domain.ts";
import { boundedBody } from "./http.ts";
export interface Update {
  update_id: number;
  message?: {
    text?: string;
    from?: { id: number };
    chat: { id: number; type: string };
  };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number };
    message?: { message_id: number; chat: { id: number; type: string } };
  };
}
export class TelegramError extends WorkError {
  constructor(
    code: string,
    public uncertain: boolean,
    retryAt?: number,
    permanent = false,
  ) {
    super(code, retryAt, permanent);
  }
}
export interface BotCommand {
  command: string;
  description: string;
}
export interface Messenger {
  send(message: Message): Promise<number>;
  updates(offset: number, signal: AbortSignal): Promise<Update[]>;
  answerCallback(id: string): Promise<void>;
}
export class Telegram implements Messenger {
  constructor(
    private token: string,
    private chat: string,
    private fetcher: typeof fetch = fetch,
  ) {}
  private async call(
    method: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetcher(
        `https://api.telegram.org/bot${this.token}/${method}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.any([
            AbortSignal.timeout(method === "getUpdates" ? 40_000 : 30_000),
            ...(signal ? [signal] : []),
          ]),
        },
      );
    } catch {
      throw new TelegramError("telegram_network", method.startsWith("send"));
    }
    let data: {
      ok: boolean;
      result?: unknown;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    };
    try {
      data = JSON.parse((await boundedBody(response, 4_000_000)).toString());
    } catch {
      throw new TelegramError(
        "telegram_invalid_response",
        method.startsWith("send"),
      );
    }
    if (!data.ok) {
      const status = data.error_code ?? response.status;
      if (
        method === "deleteMessage" &&
        status === 400 &&
        data.description?.includes("message to delete not found")
      )
        return true;
      if (
        method.startsWith("editMessage") &&
        status === 400 &&
        data.description?.includes("message is not modified")
      )
        return true;
      throw new TelegramError(
        `telegram_http_${status}`,
        status >= 500,
        status === 429
          ? Date.now() + (data.parameters?.retry_after ?? 60) * 1000
          : undefined,
        status >= 400 && status < 500 && status !== 429,
      );
    }
    return data.result;
  }
  async send(message: Message) {
    const markup = { inline_keyboard: message.buttons ?? [] };
    let result: unknown;
    if (message.editId && message.buttonsOnly)
      result = await this.call("editMessageReplyMarkup", {
        chat_id: this.chat,
        message_id: message.editId,
        reply_markup: markup,
      });
    else if (message.editId && message.photo && message.photoEdit)
      result = await this.call("editMessageMedia", {
        chat_id: this.chat,
        message_id: message.editId,
        media: { type: "photo", media: message.photo, caption: message.text },
        reply_markup: markup,
      });
    else if (message.editId && !message.photo)
      result = await this.call("editMessageText", {
        chat_id: this.chat,
        message_id: message.editId,
        text: message.text,
        reply_markup: markup,
      });
    else if (message.photo)
      result = await this.call("sendPhoto", {
        chat_id: this.chat,
        photo: message.photo,
        caption: message.text,
        reply_markup: markup,
      });
    else
      result = await this.call("sendMessage", {
        chat_id: this.chat,
        text: message.text,
        reply_markup: markup,
        link_preview_options: { is_disabled: true },
      });
    if (
      result &&
      typeof result === "object" &&
      "message_id" in result &&
      typeof result.message_id === "number"
    )
      return result.message_id;
    if (result === true && message.editId) return message.editId;
    throw new TelegramError("telegram_missing_message_id", true);
  }
  async deleteMessage(messageId: number) {
    await this.call("deleteMessage", {
      chat_id: this.chat,
      message_id: messageId,
    });
  }
  async markUnavailable(messageId: number, message: Message) {
    const title = message.text
      .split("\n")[0]
      .replace(/ · (?:Preis offen|[\d.,]+ €)$/, "")
      .trim();
    const text = `${title.slice(0, 300) || "Anzeige"}\nNicht mehr verfügbar`;
    await this.call(message.photo ? "editMessageCaption" : "editMessageText", {
      chat_id: this.chat,
      message_id: messageId,
      ...(message.photo
        ? { caption: text }
        : { text, link_preview_options: { is_disabled: true } }),
      reply_markup: { inline_keyboard: [] },
    });
  }

  async updates(offset: number, signal: AbortSignal) {
    const result = await this.call(
      "getUpdates",
      { offset, timeout: 25, allowed_updates: ["message", "callback_query"] },
      signal,
    );
    if (!Array.isArray(result))
      throw new TelegramError("telegram_invalid_updates", false);
    return result as Update[];
  }
  async answerCallback(key: string) {
    await this.call("answerCallbackQuery", { callback_query_id: key });
  }
  // Fills Telegram's command menu, only in the owner's private chat.
  async setCommands(commands: BotCommand[]) {
    await this.call("setMyCommands", {
      commands: commands.map(({ command, description }) => ({
        command,
        description,
      })),
      scope: { type: "chat", chat_id: Number(this.chat) },
    });
  }
}
