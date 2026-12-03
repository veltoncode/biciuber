import { classifyRideEvent, mapLimited, sendWithRetry } from "./delivery.js";
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.33.1";
import webPush from "npm:web-push@3.6.7";

// Definição das mensagens
const messages = {
  "pt-BR": {
    "NEW_RIDE": { title: "Nova corrida no BiciTaxi", body: "Há uma nova solicitação disponível." },
    "RIDE_ACCEPTED": { title: "Bicitáxi encontrado", body: "Um bicitaxista aceitou sua solicitação." },
    "DRIVER_ARRIVING": { title: "Bicitaxista a caminho", body: "Seu bicitaxista está a caminho." },
    "DRIVER_ARRIVED": { title: "O bicitaxista chegou", body: "Seu bicitaxista está aguardando no local." },
    "RIDE_CANCELLED": { title: "Corrida cancelada", body: "O passageiro cancelou a corrida." },
    "RIDE_COMPLETED": { title: "Corrida concluída", body: "Sua corrida foi concluída." }
  },
  "en": {
    "NEW_RIDE": { title: "New BiciTaxi Request", body: "There is a new ride request available." },
    "RIDE_ACCEPTED": { title: "Driver Found", body: "A driver has accepted your request." },
    "DRIVER_ARRIVING": { title: "Driver Arriving", body: "Your driver is on the way." },
    "DRIVER_ARRIVED": { title: "Driver Arrived", body: "Your driver is waiting at the location." },
    "RIDE_CANCELLED": { title: "Ride Cancelled", body: "The passenger cancelled the ride." },
    "RIDE_COMPLETED": { title: "Ride Completed", body: "Your ride is completed." }
  },
  "fr": {
    "NEW_RIDE": { title: "Nouvelle course BiciTaxi", body: "Une nouvelle demande est disponible." },
    "RIDE_ACCEPTED": { title: "Chauffeur trouvé", body: "Un chauffeur a accepté votre demande." },
    "DRIVER_ARRIVING": { title: "Chauffeur en route", body: "Votre chauffeur est en route." },
    "DRIVER_ARRIVED": { title: "Chauffeur arrivé", body: "Votre chauffeur attend sur place." },
    "RIDE_CANCELLED": { title: "Course annulée", body: "Le passager a annulé la course." },
    "RIDE_COMPLETED": { title: "Course terminée", body: "Votre course est terminée." }
  }
};

serve(async (req) => {
  try {
    const authHeader = req.headers.get("authorization");
    if (!authHeader) return new Response("Unauthorized", { status: 401 });
    const supabaseClient = createClient(
      Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );
    const { data: authorized, error: authError } = await supabaseClient.rpc("is_ride_push_webhook_authorized", {
      p_authorization: authHeader
    });
    if (authError) throw authError;
    if (authorized !== true) return new Response("Unauthorized", { status: 401 });

    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    let payload;
    let eventType;
    try {
      payload = await req.json();
      if (payload?.type !== "HEALTH_CHECK") eventType = classifyRideEvent(payload);
    } catch {
      return new Response("Invalid webhook", { status: 400 });
    }
    if (payload.type === "HEALTH_CHECK") {
      const ready = ["VAPID_PUBLIC_KEY","VAPID_PRIVATE_KEY","VAPID_SUBJECT"].every(key => Boolean(Deno.env.get(key)));
      return new Response(JSON.stringify({ ready }), { status: ready ? 200 : 503, headers: { "Content-Type": "application/json" } });
    }
    const { record } = payload;

    if (!eventType) {
      // Mudança irrelevante para push
      return new Response("Ignored", { status: 200 });
    }

    // Do not notify a stale webhook transition after the ride has already moved on.
    const { data: currentRide, error: rideError } = await supabaseClient.from("rides")
      .select("id,status,driver_id,expires_at").eq("id", record.id).maybeSingle();
    if (rideError) throw rideError;
    if (!currentRide || currentRide.status !== record.status ||
        (eventType === "NEW_RIDE" && Date.parse(currentRide.expires_at) <= Date.now())) {
      return new Response("Stale event ignored", { status: 200 });
    }
    record.driver_id = currentRide.driver_id;

    // Configuração Web Push
    const vapidPublic = Deno.env.get("VAPID_PUBLIC_KEY");
    const vapidPrivate = Deno.env.get("VAPID_PRIVATE_KEY");
    const vapidSubject = Deno.env.get("VAPID_SUBJECT");

    if (!vapidPublic || !vapidPrivate || !vapidSubject) {
      console.error("VAPID keys not configured in Edge Function envs.");
      return new Response("VAPID not configured", { status: 500 });
    }

    webPush.setVapidDetails(vapidSubject, vapidPublic, vapidPrivate);

    let query = supabaseClient.from("push_subscriptions").select("*").eq("is_active", true).not("device_id", "is", null);

    // Filtrar destinatários adequados
    if (eventType === "NEW_RIDE") {
      const { data: availableDrivers, error: driversError } = await supabaseClient
        .from("drivers")
        .select("id")
        .eq("is_available", true).eq("status", "approved");
      if (driversError) throw driversError;

      if (!availableDrivers || availableDrivers.length === 0) {
        return new Response("No available drivers", { status: 200 });
      }

      const availableDriverIds = availableDrivers.map((d: any) => d.id);

      const { data: busyRides, error: busyError } = await supabaseClient
        .from("rides")
        .select("driver_id")
        .in("status", ["ACCEPTED", "DRIVER_ARRIVING", "DRIVER_ARRIVED", "IN_PROGRESS"])
        .not("driver_id", "is", null);

      if (busyError) throw busyError;
      const busyDriverIds = busyRides ? busyRides.map((r: any) => r.driver_id) : [];
      const eligibleDriverIds = availableDriverIds.filter((id: string) => !busyDriverIds.includes(id));

      if (eligibleDriverIds.length === 0) {
        return new Response("All drivers are busy", { status: 200 });
      }

      query = query.eq("user_type", "DRIVER").not("driver_id", "is", null).in("driver_id", eligibleDriverIds);
    } else if (eventType === "RIDE_CANCELLED") {
      query = query.eq("user_type", "DRIVER").eq("driver_id", record.driver_id);
    } else {
      // Eventos voltados ao passageiro (ACCEPTED, ARRIVING, ARRIVED, COMPLETED)
      query = query.eq("user_type", "PASSENGER").eq("passenger_ride_id", record.id);
    }

    const { data: subscriptions, error } = await query;

    if (error) throw error;
    if (!subscriptions || subscriptions.length === 0) {
      return new Response("No target subscriptions", { status: 200 });
    }

    const outcomes = await mapLimited(subscriptions, async (sub) => {
      const identity = { p_subscription_id: sub.id, p_ride_id: record.id, p_event_type: eventType };
      const { data: claim, error: claimError } = await supabaseClient.rpc("claim_push_delivery", identity);
      if (claimError) throw claimError;
      if (claim === "sent") return "skipped";
      if (claim !== "claimed") return "failed";
      const lang = Object.hasOwn(messages, sub.language) ? sub.language : "pt-BR";
      const { title, body } = messages[lang][eventType];

      const payload = JSON.stringify({
        title,
        body,
        icon: "/icons/bicitaxi-afua-transparent.png",
        tag: `ride-${record.id}-${eventType}`, // evita repetições do mesmo status na tela
        data: {
          url: sub.user_type === "DRIVER" ? "/motorista" : "/app",
          rideId: record.id,
          type: eventType
        }
      });

      const pushSub = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.p256dh,
          auth: sub.auth
        }
      };

      try {
        await sendWithRetry(() => webPush.sendNotification(pushSub, payload, { TTL: 60, timeout: 10000 }));
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          const { error: cleanupError } = await supabaseClient.from("push_devices").delete().eq("id", sub.device_id);
          if (cleanupError) throw cleanupError;
          return "expired";
        }
        const { error: releaseError } = await supabaseClient.rpc("finish_push_delivery", { ...identity, p_success: false });
        if (releaseError) throw releaseError;
        return "failed";
      }
      const { error: ackError } = await supabaseClient.rpc("finish_push_delivery", { ...identity, p_success: true });
      if (ackError) throw ackError;
      const { error: usedError } = await supabaseClient.from("push_subscriptions").update({ last_used_at: new Date().toISOString() }).eq("id", sub.id);
      if (usedError) throw usedError;
      return "sent";
    });
    const counts = { sent: 0, failed: 0, expired: 0, skipped: 0 };
    for (const outcome of outcomes) counts[outcome]++;
    return new Response(JSON.stringify({ success: counts.failed === 0, ...counts }), {
      headers: { "Content-Type": "application/json", "Retry-After": "5" },
      status: counts.failed ? 503 : 200,
    });

  } catch (err) {
    console.error("Erro interno na Edge Function:", { code: err?.code || "DELIVERY_ERROR" });
    return new Response("Push delivery temporarily unavailable", { status: 503, headers: { "Retry-After": "5" } });
  }
});
