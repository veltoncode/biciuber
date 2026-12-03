import { getStoredDriverSession } from "./driverAuth.js";
import { supabase } from "../lib/supabaseClient.js";

// Converte a chave pública VAPID base64 para Uint8Array (exigência da Push API)
export function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding)
    .replace(/\-/g, "+")
    .replace(/_/g, "/");

  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);

  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

// Verifica se o navegador suporta Web Push e Service Workers
export function isPushSupported() {
  const isSupported = "serviceWorker" in navigator && "PushManager" in window;
  
  // No iOS < 16.4 ou se o app não estiver adicionado à tela de início (standalone),
  // o PushManager não existe. Então isso já cobre o bloqueio de Safari antigo.
  return isSupported;
}

// Detecta se é um dispositivo iOS para orientar o usuário a instalar a PWA (Adicionar à Tela de Início)
export function isIOS() {
  return (
    [
      'iPad Simulator',
      'iPhone Simulator',
      'iPod Simulator',
      'iPad',
      'iPhone',
      'iPod'
    ].includes(navigator.platform)
    || (navigator.userAgent.includes("Mac") && "ontouchend" in document)
  );
}

// Verifica se está rodando como PWA (standalone)
export function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

// Obtém a permissão atual (default, granted, denied)
export function getNotificationPermission() {
  if (!("Notification" in window)) return "denied";
  return Notification.permission;
}

// Pede permissão explicitamente ao usuário (deve ser atrelado a um clique)
export async function requestNotificationPermission() {
  if (!("Notification" in window)) return "denied";
  return await Notification.requestPermission();
}

// Inscreve o navegador no serviço Web Push gerando a assinatura
export async function subscribeToPush(forceRenew = false) {
  if (!isPushSupported()) {
    throw new Error("Push notifications are not supported in this browser.");
  }

  const registration = await navigator.serviceWorker.ready;
  let existingSubscription = await registration.pushManager.getSubscription();

  if (existingSubscription && forceRenew) {
    try {
      await existingSubscription.unsubscribe();
      existingSubscription = null;
    } catch (e) {
      console.warn("Erro ao desinscrever para renovação:", e);
    }
  }

  if (existingSubscription) {
    return existingSubscription;
  }

  const vapidPublicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;
  if (!vapidPublicKey) {
    throw new Error("VITE_VAPID_PUBLIC_KEY is not defined in environment variables.");
  }

  const convertedVapidKey = urlBase64ToUint8Array(vapidPublicKey);

  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: convertedVapidKey,
  });

  return subscription;
}

// Consulta a assinatura atual do navegador sem criar ou renovar.
export async function getCurrentPushSubscription() {
  if (!isPushSupported()) return null;

  const registration = await navigator.serviceWorker.ready;
  return await registration.pushManager.getSubscription();
}

// Desinscreve o navegador
export async function unsubscribeFromPush() {
  if (!isPushSupported()) return;

  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();

  if (subscription) {
    const token = getDeviceTokens()[subscription.endpoint];
    if (!token) return; // No authority to delete a server-side binding.
    const { data: canUnsubscribe, error } = await supabase.rpc("disable_push_subscription", {
      p_endpoint: subscription.endpoint, p_device_token: token, p_user_type: "DRIVER"
    });
    if (error) throw error;
    if (canUnsubscribe) {
      await subscription.unsubscribe();
      const tokens = getDeviceTokens();
      delete tokens[subscription.endpoint];
      localStorage.setItem(DEVICE_TOKENS_KEY, JSON.stringify(tokens));
    }
  }
}

// Auxiliar para extrair chaves da assinatura em Base64
function extractKeys(subscription) {
  const p256dh = subscription.getKey("p256dh");
  const auth = subscription.getKey("auth");

  return {
    p256dh: p256dh ? btoa(String.fromCharCode.apply(null, new Uint8Array(p256dh))) : "",
    auth: auth ? btoa(String.fromCharCode.apply(null, new Uint8Array(auth))) : "",
  };
}

const DEVICE_TOKENS_KEY = "bicitaxi-push-device-tokens";
function getDeviceTokens() {
  try { return JSON.parse(localStorage.getItem(DEVICE_TOKENS_KEY) || "{}"); }
  catch { return {}; }
}

async function registerBinding(identity, language, renew = false) {
  const subscription = await subscribeToPush(renew);
  const { p256dh, auth } = extractKeys(subscription);
  const tokens = getDeviceTokens();
  const { data, error } = await supabase.rpc("upsert_push_subscription", {
    p_endpoint: subscription.endpoint, p_p256dh: p256dh, p_auth: auth,
    p_device_token: tokens[subscription.endpoint] || null,
    p_session_token: null, p_passenger_ride_id: null, p_public_tracking_token: null,
    ...identity, p_user_agent: navigator.userAgent, p_language: language
  });
  if (error) {
    // Renew only when the browser lost its device capability, never on DB/network errors.
    if (!renew && error.message?.includes("PUSH_DEVICE_REQUIRED")) return registerBinding(identity, language, true);
    throw error;
  }
  const latest = getDeviceTokens();
  latest[subscription.endpoint] = data;
  localStorage.setItem(DEVICE_TOKENS_KEY, JSON.stringify(latest));
  return true;
}

// Silent login synchronization and the subscribe card can run together.
// Serialize enrollment so both use the capability returned by the first request.
let registrationQueue = Promise.resolve();
function enqueueRegistration(work) {
  const result = registrationQueue.then(work, work);
  registrationQueue = result.catch(() => {});
  return result;
}

export async function registerDriverPushSubscription(driverId, language = "pt-BR", forceRenew = false) {
  const session = getStoredDriverSession();
  if (!session || session.id !== driverId) throw new Error("UNAUTHORIZED");
  return enqueueRegistration(() => registerBinding({ p_user_type: "DRIVER", p_session_token: session.sessionToken }, language, forceRenew));
}

export async function registerPassengerPushSubscription(rideId, publicTrackingToken, language = "pt-BR") {
  return enqueueRegistration(() => registerBinding({ p_user_type: "PASSENGER", p_passenger_ride_id: rideId, p_public_tracking_token: publicTrackingToken }, language));
}
