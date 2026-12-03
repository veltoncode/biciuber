import { supabase } from "../lib/supabaseClient";
import { getStoredDriverSession } from "./driverAuth.js";

// Only the latest sample is stored. RPCs authorize the driver and passenger;
// samples older than 30 seconds are not returned. No public Broadcast channel.
export function createRideLocationSession(rideId) {
  const token = getStoredDriverSession()?.sessionToken;
  const session = {
    rideId, token, closed: false,
    async subscribe(callback) {
      try {
        const { data, error } = await supabase.rpc("get_driver_profile", { p_session_token: token });
        if (!session.closed) callback(!error && data?.length ? "SUBSCRIBED" : "CHANNEL_ERROR", error);
      } catch (error) {
        if (!session.closed) callback("CHANNEL_ERROR", error);
      }
    }
  };
  return session;
}

export async function publishDriverLocation(session, location) {
  if (!session || session.closed) return;
  const { latitude, longitude, accuracy } = location;
  if (![latitude, longitude, accuracy].every(Number.isFinite) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || accuracy < 0) return;
  const { error } = await supabase.rpc("publish_ride_location", {
    p_ride_id: session.rideId, p_session_token: session.token,
    p_lat: latitude, p_lng: longitude, p_accuracy: accuracy
  });
  if (error) throw error;
}

export function subscribeToDriverLocation(rideId, trackingToken, onLocation, onError) {
  let closed = false;
  let timer;
  let expiryTimer;
  const tick = async () => {
    try {
      const { data, error } = await supabase.rpc("read_ride_location", {
        p_ride_id: rideId, p_tracking_token: trackingToken
      });
      if (error) throw error;
      const sample = data?.[0];
      if (!closed) {
        clearTimeout(expiryTimer);
        onLocation(sample ? { ...sample, timestamp: Date.parse(sample.updated_at) } : null);
        if (sample) expiryTimer = setTimeout(() => { if (!closed) onLocation(null); }, 30000);
      }
    } catch (err) { if (!closed) { onLocation(null); onError?.(err); } }
    if (!closed) timer = setTimeout(tick, 3000);
  };
  tick();
  return () => { closed = true; clearTimeout(timer); clearTimeout(expiryTimer); };
}

export function stopRideLocationSession(session) {
  if (!session) return;
  session.closed = true;
  supabase.rpc("stop_ride_location", { p_ride_id: session.rideId, p_session_token: session.token })
    .then(({ error }) => { if (error) console.warn("Não foi possível encerrar a localização."); })
    .catch(() => console.warn("Não foi possível encerrar a localização."));
}
