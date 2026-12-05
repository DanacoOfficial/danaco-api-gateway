// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/routes/messages.ts
// Responsibility:   Model endpoints: POST /v1/messages (also streaming) and GET /v1/models.
// Dependencies:     ../auth.ts, ../context.ts, ../models/broker.ts, ../models/request-info.ts, ../util.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł obsługuje punkty modeli zgodne z umową interfejsu: `POST /v1/messages` (także w trybie
// strumieniowym SSE) oraz `GET /v1/models`. Moduł sprawdza limity planu użytkownika, dopuszcza
// żądanie przez limit minutowy i równoległości, a następnie przekazuje je brokerowi dostawcy.

import type { Principal } from "../auth.ts";
import type { AppContext } from "../context.ts";
import { providerStyleError } from "../models/broker.ts";
import { requestModel } from "../models/request-info.ts";
import { GatewayError, jsonResponse } from "../util.ts";

/** Funkcja zwalnia miejsce w limicie równoległości dopiero po odczytaniu albo porzuceniu treści odpowiedzi. */
function holdUntilDone(response: Response, release: () => void): Response {
  let released = false;
  /** Funkcja zwalnia miejsce w limicie dokładnie raz, niezależnie od liczby wywołań. */
  const once = (): void => {
    if (released) return;
    released = true;
    release();
  };
  if (!response.body) {
    once();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    /** Metoda pobiera kolejny fragment odpowiedzi i zwalnia miejsce w limicie po zakończeniu albo błędzie strumienia. */
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          once();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        once();
        controller.error(error);
      }
    },
    /** Metoda zwalnia miejsce w limicie i przerywa czytanie źródła, gdy klient porzuci odpowiedź. */
    async cancel(reason) {
      once();
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Funkcja przekształca błąd bramy w odpowiedź w kształcie błędu interfejsu Messages. */
function asProviderError(error: GatewayError): Response {
  const type = error.status === 429 ? "rate_limit_error" : error.status === 403 ? "permission_error" : error.status === 401 ? "authentication_error" : error.status === 400 ? "invalid_request_error" : "api_error";
  const retry = error.headers["retry-after"];
  return providerStyleError(error.status, type, error.message, retry ? Number(retry) : undefined);
}

/** Funkcja czyta treść żądania do pamięci i zgłasza błąd 413, gdy treść przekracza `limit` bajtów. */
async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) throw new GatewayError(413, "payload_too_large", "Treść żądania przekracza dopuszczalny rozmiar");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > limit) throw new GatewayError(413, "payload_too_large", "Treść żądania przekracza dopuszczalny rozmiar");
  return bytes;
}

/** Funkcja obsługuje `POST /v1/messages`: sprawdza zakres, limity i dozwolone modele, a następnie przekazuje żądanie dostawcy. */
async function handleMessages(ctx: AppContext, request: Request, principal: Principal): Promise<Response> {
  try {
    ctx.auth.requireScope(principal, "models");
    const plan = await ctx.auth.planOf(principal.user);
    await ctx.meter.enforce(principal.user.id, plan);
    const body = await readBody(request, ctx.config.server.maxBodyBytes);
    const model = requestModel(body);
    if (plan.allowedModels.length > 0 && !plan.allowedModels.includes(model))
      throw new GatewayError(403, "model_not_allowed", `Plan ${plan.name} nie obejmuje modelu ${model}`);
    const admission = await ctx.clientLimits.enter(principal.user.id, [plan.requestsPerMinute, plan.concurrentRequests]);
    if (!admission.admitted) return providerStyleError(429, "rate_limit_error", admission.reason, admission.retryAfterSeconds);
    const role = request.headers.get("x-danaco-role") === "background" ? "background" : "main";
    let response: Response;
    try {
      response = await ctx.broker.forward({ method: "POST", path: "/v1/messages", headers: request.headers, body, userId: principal.user.id, role, signal: request.signal });
    } catch (error) {
      ctx.clientLimits.leave(principal.user.id);
      throw error;
    }
    return holdUntilDone(response, () => ctx.clientLimits.leave(principal.user.id));
  } catch (error) {
    if (error instanceof GatewayError) return asProviderError(error);
    ctx.log.error("messages_failed", { error: (error as Error).message });
    return providerStyleError(502, "api_error", "Połączenie z dostawcą modelu nie powiodło się");
  }
}

/** Funkcja obsługuje `GET /v1/models`: zwraca listę z konfiguracji albo przekazuje zapytanie do dostawcy. */
async function handleModels(ctx: AppContext, request: Request, principal: Principal): Promise<Response> {
  try {
    ctx.auth.requireScope(principal, "models");
    const plan = await ctx.auth.planOf(principal.user);
    if (ctx.config.models.length > 0) {
      const visible = ctx.config.models.filter((model) => plan.allowedModels.length === 0 || plan.allowedModels.includes(model.id));
      const data = visible.map((model) => ({ type: "model", id: model.id, display_name: model.displayName, created_at: ctx.config.modelCreatedAt }));
      return jsonResponse(200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null });
    }
    const search = new URL(request.url).search;
    return await ctx.broker.forward({ method: "GET", path: `/v1/models${search}`, headers: request.headers, body: undefined, userId: principal.user.id, signal: request.signal });
  } catch (error) {
    if (error instanceof GatewayError) return asProviderError(error);
    ctx.log.error("models_failed", { error: (error as Error).message });
    return providerStyleError(502, "api_error", "Połączenie z dostawcą modelu nie powiodło się");
  }
}

export { handleMessages, handleModels, holdUntilDone };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
