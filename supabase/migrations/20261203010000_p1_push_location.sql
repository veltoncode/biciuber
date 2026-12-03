BEGIN;

-- A device capability controls reassociation/deletion of its push endpoint.
CREATE TABLE public.push_devices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 endpoint text NOT NULL UNIQUE,
 owner_token uuid NOT NULL DEFAULT gen_random_uuid(),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.push_devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.push_devices FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.push_devices TO service_role;
ALTER TABLE public.push_subscriptions ADD COLUMN device_id uuid REFERENCES public.push_devices(id) ON DELETE CASCADE;
ALTER TABLE public.push_subscriptions DROP CONSTRAINT push_subscriptions_endpoint_key;
CREATE UNIQUE INDEX push_driver_binding ON public.push_subscriptions(device_id,driver_id) WHERE user_type = 'DRIVER';
CREATE UNIQUE INDEX push_passenger_binding ON public.push_subscriptions(device_id,passenger_ride_id) WHERE user_type = 'PASSENGER';
-- Legacy bindings have no proven device owner: require re-enrollment.
UPDATE public.push_subscriptions SET is_active = false;
REVOKE ALL ON public.push_subscriptions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.push_subscriptions TO service_role;

CREATE FUNCTION public.upsert_push_subscription(
 p_endpoint text, p_p256dh text, p_auth text, p_user_type text,
 p_session_token uuid DEFAULT NULL, p_passenger_ride_id uuid DEFAULT NULL,
 p_public_tracking_token uuid DEFAULT NULL, p_device_token uuid DEFAULT NULL,
 p_user_agent text DEFAULT NULL, p_language text DEFAULT 'pt-BR'
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_driver uuid; v_device public.push_devices; v_ride public.rides;
BEGIN
 IF p_user_type = 'DRIVER' THEN
   v_driver := public.driver_session_identity(p_session_token);
   IF v_driver IS NULL THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 ELSIF p_user_type = 'PASSENGER' THEN
   SELECT * INTO v_ride FROM public.rides WHERE id = p_passenger_ride_id AND public_tracking_token = p_public_tracking_token
     AND status IN ('REQUESTED','ACCEPTED','DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS');
   IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 ELSE RAISE EXCEPTION 'INVALID_USER_TYPE'; END IF;
 -- Permit only known HTTPS push services, never arbitrary network destinations.
 IF p_endpoint IS NULL OR length(p_endpoint) > 4096 OR p_endpoint !~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-zA-Z0-9-]+\.notify\.windows\.com)/[^[:space:]]+$'
 OR p_p256dh IS NULL OR p_p256dh !~ '^[A-Za-z0-9+/=_-]{80,128}$'
 OR p_auth IS NULL OR p_auth !~ '^[A-Za-z0-9+/=_-]{20,32}$' THEN RAISE EXCEPTION 'INVALID_PUSH_SUBSCRIPTION'; END IF;
 INSERT INTO public.push_devices(endpoint) VALUES(p_endpoint) ON CONFLICT DO NOTHING RETURNING * INTO v_device;
 IF NOT FOUND THEN
   SELECT * INTO v_device FROM public.push_devices WHERE endpoint=p_endpoint FOR UPDATE;
   IF p_device_token IS DISTINCT FROM v_device.owner_token THEN RAISE EXCEPTION 'PUSH_DEVICE_REQUIRED'; END IF;
 END IF;
 IF p_user_type = 'DRIVER' THEN
   -- One signed-in driver per browser; passenger bindings remain independent.
   DELETE FROM public.push_subscriptions WHERE device_id = v_device.id AND user_type = 'DRIVER' AND driver_id <> v_driver;
   INSERT INTO public.push_subscriptions(device_id,endpoint,p256dh,auth,user_type,driver_id,user_agent,language,last_used_at)
   VALUES(v_device.id,p_endpoint,p_p256dh,p_auth,'DRIVER',v_driver,left(p_user_agent,512),CASE WHEN p_language IN ('pt-BR','en','fr') THEN p_language ELSE 'pt-BR' END,now())
   ON CONFLICT(device_id,driver_id) WHERE user_type = 'DRIVER' DO UPDATE
    SET p256dh=excluded.p256dh,auth=excluded.auth,is_active=true,language=excluded.language,last_used_at=now();
 ELSE
   INSERT INTO public.push_subscriptions(device_id,endpoint,p256dh,auth,user_type,passenger_ride_id,public_tracking_token,user_agent,language,last_used_at)
   VALUES(v_device.id,p_endpoint,p_p256dh,p_auth,'PASSENGER',p_passenger_ride_id,p_public_tracking_token,left(p_user_agent,512),CASE WHEN p_language IN ('pt-BR','en','fr') THEN p_language ELSE 'pt-BR' END,now())
   ON CONFLICT(device_id,passenger_ride_id) WHERE user_type = 'PASSENGER' DO UPDATE
    SET p256dh=excluded.p256dh,auth=excluded.auth,is_active=true,language=excluded.language,last_used_at=now();
 END IF;
 RETURN v_device.owner_token;
END;
$$;
CREATE FUNCTION public.disable_push_subscription(p_endpoint text,p_device_token uuid,p_user_type text DEFAULT 'DRIVER')
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_device public.push_devices;
BEGIN
 SELECT * INTO v_device FROM public.push_devices WHERE endpoint=p_endpoint AND owner_token=p_device_token FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 DELETE FROM public.push_subscriptions WHERE device_id=v_device.id AND user_type=p_user_type;
 IF NOT EXISTS(SELECT 1 FROM public.push_subscriptions WHERE device_id=v_device.id AND is_active) THEN
   DELETE FROM public.push_devices WHERE id=v_device.id;
   RETURN true;
 END IF;
 RETURN false;
END;
$$;

-- Store only the latest GPS sample. It is unreadable after 30 seconds, and removed
-- on explicit stop/ride termination; pruning on every write removes abandoned rows.
CREATE TABLE public.ride_live_locations (
 ride_id uuid PRIMARY KEY REFERENCES public.rides(id) ON DELETE CASCADE,
 latitude double precision NOT NULL CHECK(latitude BETWEEN -90 AND 90),
 longitude double precision NOT NULL CHECK(longitude BETWEEN -180 AND 180),
 accuracy double precision NOT NULL CHECK(accuracy BETWEEN 0 AND 5000),
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ride_live_locations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ride_live_locations FROM PUBLIC, anon, authenticated;
CREATE FUNCTION public.publish_ride_location(p_ride_id uuid,p_session_token uuid,p_lat double precision,p_lng double precision,p_accuracy double precision)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_driver uuid := public.driver_session_identity(p_session_token);
BEGIN
 IF v_driver IS NULL THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 PERFORM 1 FROM public.rides WHERE id=p_ride_id AND driver_id=v_driver
 AND status IN ('ACCEPTED','DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS') FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 DELETE FROM public.ride_live_locations WHERE updated_at < now()-interval '30 seconds';
 INSERT INTO public.ride_live_locations(ride_id,latitude,longitude,accuracy) VALUES(p_ride_id,p_lat,p_lng,p_accuracy)
 ON CONFLICT(ride_id) DO UPDATE SET latitude=excluded.latitude,longitude=excluded.longitude,accuracy=excluded.accuracy,updated_at=now();
END;
$$;
CREATE FUNCTION public.read_ride_location(p_ride_id uuid,p_tracking_token uuid)
RETURNS TABLE(latitude double precision,longitude double precision,accuracy double precision,updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 SELECT l.latitude,l.longitude,l.accuracy,l.updated_at FROM public.ride_live_locations l JOIN public.rides r ON r.id=l.ride_id
 WHERE r.id=p_ride_id AND r.public_tracking_token=p_tracking_token AND r.status IN ('ACCEPTED','DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS')
 AND l.updated_at > now()-interval '30 seconds';
$$;
CREATE FUNCTION public.stop_ride_location(p_ride_id uuid,p_session_token uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 DELETE FROM public.ride_live_locations l USING public.rides r
 WHERE l.ride_id=r.id AND r.id=p_ride_id AND r.driver_id=public.driver_session_identity(p_session_token);
END;
$$;
CREATE FUNCTION public.cleanup_finished_ride_location()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF NEW.status IN ('CANCELLED','COMPLETED','EXPIRED') THEN DELETE FROM public.ride_live_locations WHERE ride_id=NEW.id; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER cleanup_finished_ride_location AFTER UPDATE OF status ON public.rides FOR EACH ROW EXECUTE FUNCTION public.cleanup_finished_ride_location();
REVOKE EXECUTE ON FUNCTION public.upsert_push_subscription(text,text,text,text,uuid,uuid,uuid,uuid,text,text), public.disable_push_subscription(text,uuid,text),
 public.publish_ride_location(uuid,uuid,double precision,double precision,double precision),public.read_ride_location(uuid,uuid),public.stop_ride_location(uuid,uuid),public.cleanup_finished_ride_location() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_push_subscription(text,text,text,text,uuid,uuid,uuid,uuid,text,text), public.disable_push_subscription(text,uuid,text),
 public.publish_ride_location(uuid,uuid,double precision,double precision,double precision),public.read_ride_location(uuid,uuid),public.stop_ride_location(uuid,uuid) TO anon,authenticated;
-- Delivery leases suppress concurrent/replayed webhook sends. Exactly-once delivery
-- is not claimed: a crash after sending but before acknowledgement can duplicate.
CREATE TABLE public.push_deliveries (
 subscription_id uuid REFERENCES public.push_subscriptions(id) ON DELETE CASCADE,
 ride_id uuid REFERENCES public.rides(id) ON DELETE CASCADE,
 event_type text NOT NULL,
 lease_until timestamptz NOT NULL,
 delivered_at timestamptz,
 PRIMARY KEY(subscription_id,ride_id,event_type)
);
ALTER TABLE public.push_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.push_deliveries FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.push_deliveries TO service_role;
CREATE FUNCTION public.claim_push_delivery(p_subscription_id uuid,p_ride_id uuid,p_event_type text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 INSERT INTO public.push_deliveries(subscription_id,ride_id,event_type,lease_until)
 VALUES(p_subscription_id,p_ride_id,p_event_type,now()+interval '2 minutes')
 ON CONFLICT(subscription_id,ride_id,event_type) DO UPDATE SET lease_until=excluded.lease_until
 WHERE push_deliveries.delivered_at IS NULL AND push_deliveries.lease_until <= now();
 IF FOUND THEN RETURN 'claimed'; END IF;
 IF EXISTS(SELECT 1 FROM public.push_deliveries WHERE subscription_id=p_subscription_id AND ride_id=p_ride_id AND event_type=p_event_type AND delivered_at IS NOT NULL) THEN RETURN 'sent'; END IF;
 RETURN 'busy';
END;
$$;
CREATE FUNCTION public.finish_push_delivery(p_subscription_id uuid,p_ride_id uuid,p_event_type text,p_success boolean)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 UPDATE public.push_deliveries SET delivered_at=CASE WHEN p_success THEN now() ELSE NULL END,lease_until=now()
 WHERE subscription_id=p_subscription_id AND ride_id=p_ride_id AND event_type=p_event_type;
$$;
REVOKE EXECUTE ON FUNCTION public.claim_push_delivery(uuid,uuid,text),public.finish_push_delivery(uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_push_delivery(uuid,uuid,text),public.finish_push_delivery(uuid,uuid,text,boolean) TO service_role;
-- Keep the webhook credential in Supabase Vault, never in source or client env.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name='bicitaxi_ride_push_webhook') THEN
   PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),'bicitaxi_ride_push_webhook','Database to Edge push authentication');
 END IF;
END $$;
CREATE FUNCTION public.is_ride_push_webhook_authorized(p_authorization text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 SELECT coalesce(p_authorization = 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='bicitaxi_ride_push_webhook'),false);
$$;
REVOKE EXECUTE ON FUNCTION public.is_ride_push_webhook_authorized(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.is_ride_push_webhook_authorized(text) TO service_role;
CREATE OR REPLACE FUNCTION public.send_ride_push_webhook()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_secret text;
BEGIN
 SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name='bicitaxi_ride_push_webhook';
 IF v_secret IS NULL THEN RAISE EXCEPTION 'PUSH_WEBHOOK_NOT_CONFIGURED'; END IF;
 PERFORM net.http_post(
   url := 'https://flktszawcxbijndukbpf.supabase.co/functions/v1/send-ride-push',
   headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' || v_secret),
   body := jsonb_build_object('type',TG_OP,'schema',TG_TABLE_SCHEMA,'table',TG_TABLE_NAME,'record',to_jsonb(NEW),
     'old_record',CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE NULL END),
   timeout_milliseconds := 10000);
 RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.send_ride_push_webhook() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS send_ride_push ON public.rides;
CREATE TRIGGER send_ride_push AFTER INSERT OR UPDATE ON public.rides FOR EACH ROW EXECUTE FUNCTION public.send_ride_push_webhook();
COMMIT;
