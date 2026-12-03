import { getStoredDriverSession } from "./driverAuth.js";
import { supabase } from "../lib/supabaseClient";

/**
 * Cria uma nova solicitação de corrida no Supabase.
 *
 * @param {Object} payload
 * @param {string} payload.passenger_name
 * @param {string} payload.passenger_phone
 * @param {string} payload.pickup_description
 * @param {string} payload.destination_description
 * @param {number} payload.passenger_count
 * @param {boolean} payload.has_luggage
 * @param {string} [payload.notes]
 * @returns {Promise<Object>} Dados da corrida inserida (id, public_tracking_token, status, created_at, expires_at)
 */
export async function createRide(payload) {
  const { data, error } = await supabase.rpc("create_ride", {
    p_name: payload.passenger_name.trim(),
    p_phone: payload.passenger_phone.trim(),
    p_pickup: payload.pickup_description.trim(),
    p_dest: payload.destination_description.trim(),
    p_count: Number(payload.passenger_count),
    p_luggage: Boolean(payload.has_luggage),
    p_notes: payload.notes ? payload.notes.trim() : null,
    p_lat: payload.pickup_lat !== undefined ? payload.pickup_lat : null,
    p_lng: payload.pickup_lng !== undefined ? payload.pickup_lng : null
  });

  if (error) {
    console.error("Erro ao criar corrida via RPC:", error);
    if (error.message && error.message.includes("BANNED")) {
      const customErr = new Error("BANNED");
      customErr.code = "BANNED";
      throw customErr;
    }
    throw error;
  }

  const ride = Array.isArray(data) ? data[0] : data;
  return ride;
}

/**
 * Busca todas as corridas pendentes ativas (status = 'REQUESTED', expires_at > agora, sem motorista).
 *
 * @returns {Promise<Array<Object>>} Lista de corridas pendentes do Supabase
 */
export async function getPendingRides() {


  const { data, error } = await supabase.rpc("get_pending_rides", {
    p_session_token: getStoredDriverSession()?.sessionToken
  });

  if (error) {
    console.error("Erro técnico ao consultar corridas pendentes no Supabase:", error);
    throw error;
  }

  return data || [];
}

/**
 * Aceita uma corrida de forma atômica utilizando a RPC accept_ride no Supabase.
 *
 * @param {string} rideId UUID da corrida
 * @param {string} driverId UUID do motorista
 * @returns {Promise<Object>} Dados da corrida aceita
 */
export async function acceptRide(rideId, sessionToken) {
  const { data, error } = await supabase.rpc("accept_ride", {
    p_ride_id: rideId,
    p_session_token: sessionToken
  });

  if (error) {
    console.error("Erro técnico ao executar RPC accept_ride no Supabase:", error);
    if (error.message && error.message.includes("DRIVER_ALREADY_HAS_ACTIVE_RIDE")) {
      const customErr = new Error("DRIVER_ALREADY_HAS_ACTIVE_RIDE");
      customErr.code = "DRIVER_ALREADY_HAS_ACTIVE_RIDE";
      throw customErr;
    }
    if (error.message && error.message.includes("RIDE_NOT_AVAILABLE")) {
      const customErr = new Error("RIDE_NOT_AVAILABLE");
      customErr.code = "RIDE_NOT_AVAILABLE";
      throw customErr;
    }
    throw error;
  }

  const accepted = Array.isArray(data) ? data[0] : data;
  if (!accepted) {
    const customErr = new Error("RIDE_NOT_AVAILABLE");
    customErr.code = "RIDE_NOT_AVAILABLE";
    throw customErr;
  }

  return accepted;
}

export async function cancelRide(rideId, publicTrackingToken) {
  const { data, error } = await supabase.rpc("cancel_ride", {
    p_ride_id: rideId,
    p_public_tracking_token: publicTrackingToken,
  });

  if (error) {
    console.error("Erro técnico ao executar RPC cancel_ride no Supabase:", error);
    if (error.message && error.message.includes("RIDE_NOT_CANCELLABLE")) {
      const customErr = new Error("RIDE_NOT_CANCELLABLE");
      customErr.code = "RIDE_NOT_CANCELLABLE";
      throw customErr;
    }
    throw error;
  }

  const cancelled = Array.isArray(data) ? data[0] : data;
  if (!cancelled) {
    const customErr = new Error("RIDE_NOT_CANCELLABLE");
    customErr.code = "RIDE_NOT_CANCELLABLE";
    throw customErr;
  }

  return cancelled;
}

export async function getActiveRideForDriver(driverId) {
  if (!driverId) return null;

  const { data, error } = await supabase.rpc("get_driver_rides", {
    p_session_token: getStoredDriverSession()?.sessionToken
  });

  if (error) {
    console.error("Erro técnico ao consultar corrida ativa do motorista no Supabase:", error);
    throw error;
  }

  return data?.find(r => ["ACCEPTED", "DRIVER_ARRIVING", "DRIVER_ARRIVED", "IN_PROGRESS"].includes(r.status)) || null;
}

export async function getDriverById(driverId, rideId, trackingToken) {
  if (!driverId) return null;

  const { data, error } = await supabase.rpc("get_ride_driver", {
    p_ride_id: rideId, p_tracking_token: trackingToken
  });

  if (error) {
    console.error("Erro técnico ao consultar motorista por ID no Supabase:", error);
    throw error;
  }

  return data?.[0] || null;
}

export async function updateRideStatus(rideId, newStatus, sessionToken) {
  const { data, error } = await supabase.rpc("update_driver_ride_status", {
    p_ride_id: rideId,
    p_new_status: newStatus,
    p_session_token: sessionToken
  });

  if (error) {
    console.error("Erro técnico ao executar RPC update_driver_ride_status no Supabase:", error);
    if (error.message && error.message.includes("INVALID_RIDE_STATUS_TRANSITION")) {
      const customErr = new Error("INVALID_RIDE_STATUS_TRANSITION");
      customErr.code = "INVALID_RIDE_STATUS_TRANSITION";
      throw customErr;
    }
    if (error.message && error.message.includes("RIDE_NOT_FOUND_OR_FORBIDDEN")) {
      const customErr = new Error("RIDE_NOT_FOUND_OR_FORBIDDEN");
      customErr.code = "RIDE_NOT_FOUND_OR_FORBIDDEN";
      throw customErr;
    }
    throw error;
  }

  const updated = Array.isArray(data) ? data[0] : data;
  if (!updated) {
    const customErr = new Error("UPDATE_FAILED");
    customErr.code = "UPDATE_FAILED";
    throw customErr;
  }

  return updated;
}

// Custom driver sessions are not Supabase JWTs. Poll authorized RPCs instead of
// opening a public Postgres Changes subscription that cannot carry this identity.
function poll(load, onData, onError) {
  let stopped = false;
  let timer;
  const tick = async () => {
    try {
      const data = await load();
      if (!stopped) { onData(data); onError?.(null); }
    } catch (err) { if (!stopped) onError?.(err); }
    if (!stopped) timer = setTimeout(tick, 4000);
  };
  tick();
  return () => { stopped = true; clearTimeout(timer); };
}

export function subscribeToRide(rideId, trackingToken, onChange, onError) {
  return poll(async () => {
    const { data, error } = await supabase.rpc("get_tracked_ride", {
      p_ride_id: rideId, p_tracking_token: trackingToken
    });
    if (error) throw error;
    return data?.[0];
  }, ride => { if (ride) onChange(ride); }, onError);
}

export function subscribeToPendingRides(onInsert, onUpdate, onDelete, onError) {
  let previous = new Map();
  return poll(getPendingRides, rides => {
    const next = new Map(rides.map(r => [r.id, r]));
    for (const ride of rides) {
      if (previous.has(ride.id)) onUpdate?.(ride);
      else onInsert?.(ride);
    }
    for (const [id, ride] of previous) if (!next.has(id)) onDelete?.(ride);
    previous = next;
  }, onError);
}

export function subscribeToDriverRide(driverId, onChange, onError) {
  let previous = new Map();
  return poll(async () => {
    const { data, error } = await supabase.rpc("get_driver_rides", {
      p_session_token: getStoredDriverSession()?.sessionToken
    });
    if (error) throw error;
    return data || [];
  }, rides => {
    for (const ride of rides) {
      if (previous.get(ride.id) !== ride.updated_at) onChange(ride);
    }
    previous = new Map(rides.map(r => [r.id, r.updated_at]));
  }, onError);
}

export function subscribeToDriverStatus(driverId, { onDeleted }) {
  return poll(async () => {
    const { data, error } = await supabase.rpc("get_driver_profile", {
      p_session_token: getStoredDriverSession()?.sessionToken
    });
    if (error) throw error;
    return data?.[0];
  }, profile => { if (!profile) onDeleted?.(); });
}
