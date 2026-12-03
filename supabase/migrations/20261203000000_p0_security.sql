-- P0: close public write/read paths and make server identity authoritative.
BEGIN;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'admin');
$$;
REVOKE ALL ON public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.profiles TO authenticated;

ALTER TABLE public.driver_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.passenger_bans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.driver_sessions, public.passenger_bans FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON public.passenger_bans TO authenticated;
CREATE POLICY "Admin reads bans" ON public.passenger_bans FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY "Admin deletes bans" ON public.passenger_bans FOR DELETE TO authenticated USING (public.is_admin());

-- Remove EVERY legacy policy; permissive policies combine with OR.
DO $$ DECLARE p record; BEGIN
 FOR p IN SELECT tablename, policyname FROM pg_policies
          WHERE schemaname = 'public' AND tablename IN ('drivers', 'rides') LOOP
   EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, p.tablename);
 END LOOP;
END $$;
REVOKE ALL ON public.drivers, public.rides FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE, DELETE ON public.drivers TO authenticated;
CREATE POLICY "Admin reads drivers" ON public.drivers FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY "Admin updates drivers" ON public.drivers FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());
CREATE POLICY "Admin deletes drivers" ON public.drivers FOR DELETE TO authenticated USING (public.is_admin());

CREATE OR REPLACE FUNCTION public.register_driver(p_name text, p_phone text, p_plate text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF p_name IS NULL OR length(trim(p_name)) NOT BETWEEN 1 AND 120 THEN RAISE EXCEPTION 'INVALID_NAME'; END IF;
 INSERT INTO public.drivers(name, phone, plate, status, is_available)
 VALUES (trim(p_name), regexp_replace(p_phone, '[^0-9]', '', 'g'), left(trim(p_plate), 40), 'pending', false);
END;
$$;

-- This helper never exposes session rows. Missing, expired and rejected sessions fail closed.
CREATE OR REPLACE FUNCTION public.driver_session_identity(p_session_token uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 SELECT s.driver_id FROM public.driver_sessions s JOIN public.drivers d ON d.id = s.driver_id
 WHERE s.id = p_session_token AND s.expires_at > now() AND d.status = 'approved';
$$;

DROP FUNCTION IF EXISTS public.admin_approve_driver(uuid, text, text);
CREATE OR REPLACE FUNCTION public.admin_approve_driver(p_driver_id uuid, p_pin text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF NOT public.is_admin() THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 IF p_pin IS NULL OR p_pin !~ '^[0-9]{6}$' THEN RAISE EXCEPTION 'INVALID_PIN'; END IF;
 UPDATE public.drivers SET status = 'approved', pin_hash = crypt(p_pin, gen_salt('bf')) WHERE id = p_driver_id;
 DELETE FROM public.driver_sessions WHERE driver_id = p_driver_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.driver_logout(p_session_token uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 DELETE FROM public.driver_sessions WHERE id = p_session_token;
$$;

-- Revoke existing bearer sessions: they may have been exposed before RLS was enabled.
DELETE FROM public.driver_sessions;
CREATE OR REPLACE FUNCTION public.driver_login(p_phone TEXT, p_pin TEXT)
RETURNS TABLE (session_token UUID, driver_id UUID, name TEXT, plate TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
    v_driver RECORD;
    v_session_id UUID;
BEGIN
    IF p_pin IS NULL OR p_pin !~ '^[0-9]{6}$' OR p_phone IS NULL THEN
        RAISE EXCEPTION 'INVALID_CREDENTIALS';
    END IF;
    SELECT * INTO v_driver FROM public.drivers 
    WHERE phone = regexp_replace(p_phone, '[^\d]', '', 'g');

    IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_CREDENTIALS'; END IF;
    IF v_driver.status != 'approved' THEN RAISE EXCEPTION 'INVALID_CREDENTIALS'; END IF;
    IF v_driver.pin_hash IS NULL OR v_driver.pin_hash IS DISTINCT FROM crypt(p_pin, v_driver.pin_hash) THEN 
        RAISE EXCEPTION 'INVALID_CREDENTIALS'; 
    END IF;

    -- Criar sessão
    INSERT INTO public.driver_sessions (driver_id) VALUES (v_driver.id) RETURNING id INTO v_session_id;
    
    RETURN QUERY SELECT v_session_id, v_driver.id, v_driver.name, v_driver.plate;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_ride(
    p_name TEXT, p_phone TEXT, p_pickup TEXT, p_dest TEXT, 
    p_count INT, p_luggage BOOLEAN, p_notes TEXT, p_lat FLOAT, p_lng FLOAT
)
RETURNS TABLE (
    id UUID, public_tracking_token UUID, status TEXT, 
    created_at TIMESTAMPTZ, expires_at TIMESTAMPTZ, pickup_lat FLOAT, pickup_lng FLOAT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
    v_clean_phone TEXT;
    v_recent_cancellations INT;
    v_banned_until TIMESTAMPTZ;
BEGIN
    IF p_phone IS NULL OR regexp_replace(p_phone, '[^0-9]', '', 'g') !~ '^[0-9]{10,15}$' THEN
      RAISE EXCEPTION 'INVALID_PHONE';
    END IF;
    v_clean_phone := regexp_replace(p_phone, '[^\d]', '', 'g');

    -- 1. Checar banimento
    SELECT banned_until INTO v_banned_until FROM public.passenger_bans WHERE phone = v_clean_phone;
    IF v_banned_until IS NOT NULL AND v_banned_until > now() THEN
        RAISE EXCEPTION 'BANNED' USING HINT = 'Você está bloqueado temporariamente por excesso de cancelamentos.';
    END IF;

    -- 2. Checar cancelamentos recentes (3 em 1 hora)
    SELECT COUNT(*) INTO v_recent_cancellations 
    FROM public.rides AS recent
    WHERE recent.passenger_phone = v_clean_phone
      AND recent.status = 'CANCELLED'
      AND recent.cancelled_at > (now() - INTERVAL '1 hour');

    IF v_recent_cancellations >= 3 THEN
        -- Banir por 2 horas
        INSERT INTO public.passenger_bans (phone, banned_until, reason) 
        VALUES (v_clean_phone, now() + INTERVAL '2 hours', 'Abuso de cancelamentos')
        ON CONFLICT (phone) DO UPDATE SET banned_until = now() + INTERVAL '2 hours';
        
        RAISE EXCEPTION 'BANNED' USING HINT = 'Muitos cancelamentos. Você foi bloqueado por 2 horas.';
    END IF;

    -- 3. Inserir corrida
    RETURN QUERY
    INSERT INTO public.rides AS r (
        passenger_name, passenger_phone, pickup_description, destination_description, 
        passenger_count, has_luggage, notes, pickup_lat, pickup_lng, status
    ) VALUES (
        trim(p_name), v_clean_phone, trim(p_pickup), trim(p_dest), 
        p_count, p_luggage, trim(p_notes), p_lat, p_lng, 'REQUESTED'
    ) RETURNING r.id, r.public_tracking_token, r.status, r.created_at, r.expires_at, r.pickup_lat, r.pickup_lng;
END;
$$;


-- Approved drivers opt into the public contact directory through availability.
-- Never return CPF, PIN hash, approval internals or sessions in this directory.
DROP FUNCTION public.get_available_drivers();
CREATE FUNCTION public.get_available_drivers()
RETURNS TABLE(id uuid, name text, plate text, phone text, is_available boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 SELECT d.id, d.name, d.plate, d.phone, d.is_available FROM public.drivers d
 WHERE d.status = 'approved' AND d.is_available = true ORDER BY d.name;
$$;

-- No base-table SELECT for the API: the queue is projected and session gated.
CREATE OR REPLACE FUNCTION public.get_pending_rides(p_session_token uuid)
RETURNS TABLE(id uuid, passenger_name text, pickup_description text, destination_description text,
 passenger_count integer, has_luggage boolean, notes text, status text, driver_id uuid, created_at timestamptz, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF public.driver_session_identity(p_session_token) IS NULL THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 RETURN QUERY SELECT r.id, 'Passageiro'::text, r.pickup_description, r.destination_description,
 r.passenger_count, r.has_luggage, NULL::text, r.status, r.driver_id, r.created_at, r.expires_at
 FROM public.rides r WHERE r.status = 'REQUESTED' AND r.expires_at > now() AND r.driver_id IS NULL ORDER BY r.created_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_driver_rides(p_session_token uuid)
RETURNS SETOF public.rides LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_id uuid := public.driver_session_identity(p_session_token);
BEGIN
 IF v_id IS NULL THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 RETURN QUERY SELECT r.* FROM public.rides r WHERE r.driver_id = v_id
 ORDER BY r.accepted_at DESC NULLS LAST LIMIT 20;
END;
$$;
CREATE OR REPLACE FUNCTION public.get_tracked_ride(p_ride_id uuid, p_tracking_token uuid)
RETURNS SETOF public.rides LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 SELECT r.* FROM public.rides r WHERE r.id = p_ride_id AND r.public_tracking_token = p_tracking_token;
$$;
CREATE OR REPLACE FUNCTION public.get_ride_driver(p_ride_id uuid, p_tracking_token uuid)
RETURNS TABLE(id uuid, name text, phone text, plate text, is_available boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 SELECT d.id, d.name, d.phone, d.plate, d.is_available FROM public.drivers d JOIN public.rides r ON r.driver_id = d.id
 WHERE r.id = p_ride_id AND r.public_tracking_token = p_tracking_token;
$$;
CREATE OR REPLACE FUNCTION public.get_driver_profile(p_session_token uuid)
RETURNS TABLE(id uuid, name text, plate text, is_available boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
 SELECT d.id, d.name, d.plate, d.is_available FROM public.drivers d WHERE d.id = public.driver_session_identity(p_session_token);
$$;
CREATE OR REPLACE FUNCTION public.set_driver_availability(p_session_token uuid, p_is_available boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_id uuid := public.driver_session_identity(p_session_token);
BEGIN
 IF v_id IS NULL THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 UPDATE public.drivers SET is_available = p_is_available WHERE id = v_id;
 RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.accept_ride(p_ride_id UUID, p_session_token UUID)
RETURNS TABLE (
    id UUID, passenger_name TEXT, passenger_phone TEXT, pickup_description TEXT,
    destination_description TEXT, passenger_count INTEGER, has_luggage BOOLEAN,
    notes TEXT, status TEXT, driver_id UUID, created_at TIMESTAMPTZ,
    accepted_at TIMESTAMPTZ, expires_at TIMESTAMPTZ, public_tracking_token UUID
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
    v_driver_id UUID;
    v_driver_exists BOOLEAN;
    v_driver_available BOOLEAN;
    v_ride_exists BOOLEAN;
BEGIN
    v_driver_id := public.driver_session_identity(p_session_token);

    IF v_driver_id IS NULL THEN RAISE EXCEPTION 'UNAUTHORIZED' USING HINT = 'Sessão inválida.'; END IF;

    PERFORM 1 FROM public.drivers WHERE drivers.id = v_driver_id FOR UPDATE;
    SELECT EXISTS (SELECT 1 FROM public.drivers WHERE drivers.id = v_driver_id AND drivers.status = 'approved') INTO v_driver_exists;
    IF NOT v_driver_exists THEN RAISE EXCEPTION 'DRIVER_NOT_FOUND_OR_NOT_APPROVED'; END IF;

    IF EXISTS (
        SELECT 1 FROM public.rides 
        WHERE rides.driver_id = v_driver_id AND rides.status IN ('ACCEPTED', 'DRIVER_ARRIVING', 'DRIVER_ARRIVED', 'IN_PROGRESS')
    ) THEN
        RAISE EXCEPTION 'DRIVER_ALREADY_HAS_ACTIVE_RIDE';
    END IF;

    SELECT EXISTS (SELECT 1 FROM public.drivers WHERE drivers.id = v_driver_id AND (is_available IS TRUE OR is_available IS NULL)) INTO v_driver_available;
    IF NOT v_driver_available THEN RAISE EXCEPTION 'DRIVER_NOT_AVAILABLE'; END IF;

    SELECT EXISTS (SELECT 1 FROM public.rides WHERE rides.id = p_ride_id) INTO v_ride_exists;
    IF NOT v_ride_exists THEN RAISE EXCEPTION 'RIDE_NOT_FOUND'; END IF;

    RETURN QUERY
    UPDATE public.rides R SET driver_id = v_driver_id, status = 'ACCEPTED', accepted_at = now(), updated_at = now()
    WHERE R.id = p_ride_id AND R.status = 'REQUESTED' AND R.driver_id IS NULL AND R.expires_at > now()
    RETURNING R.id, R.passenger_name, R.passenger_phone, R.pickup_description, R.destination_description,
        R.passenger_count, R.has_luggage, R.notes, R.status, R.driver_id, R.created_at, R.accepted_at,
        R.expires_at, R.public_tracking_token;

    IF NOT FOUND THEN RAISE EXCEPTION 'RIDE_NOT_AVAILABLE'; END IF;

    UPDATE public.drivers SET is_available = false WHERE drivers.id = v_driver_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_driver_ride_status(p_ride_id UUID, p_new_status TEXT, p_session_token UUID)
RETURNS TABLE (
    id UUID, status TEXT, driver_id UUID, updated_at TIMESTAMPTZ,
    driver_arrived_at TIMESTAMPTZ, started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
    v_driver_id UUID;
    v_current_status TEXT;
    v_actual_driver_id UUID;
    v_valid_transition BOOLEAN := FALSE;
BEGIN
    v_driver_id := public.driver_session_identity(p_session_token);

    IF v_driver_id IS NULL THEN RAISE EXCEPTION 'UNAUTHORIZED' USING HINT = 'Sessão inválida.'; END IF;

    SELECT R.status, R.driver_id INTO v_current_status, v_actual_driver_id
    FROM public.rides R WHERE R.id = p_ride_id;

    IF NOT FOUND THEN RAISE EXCEPTION 'RIDE_NOT_FOUND_OR_FORBIDDEN'; END IF;
    IF v_actual_driver_id IS NULL OR v_actual_driver_id <> v_driver_id THEN RAISE EXCEPTION 'RIDE_NOT_FOUND_OR_FORBIDDEN'; END IF;
    IF v_current_status IN ('CANCELLED', 'COMPLETED', 'EXPIRED') THEN RAISE EXCEPTION 'INVALID_RIDE_STATUS_TRANSITION'; END IF;

    IF v_current_status = 'ACCEPTED' AND p_new_status = 'DRIVER_ARRIVING' THEN v_valid_transition := TRUE;
    ELSIF v_current_status = 'DRIVER_ARRIVING' AND p_new_status = 'DRIVER_ARRIVED' THEN v_valid_transition := TRUE;
    ELSIF v_current_status = 'DRIVER_ARRIVED' AND p_new_status = 'IN_PROGRESS' THEN v_valid_transition := TRUE;
    ELSIF v_current_status = 'IN_PROGRESS' AND p_new_status = 'COMPLETED' THEN v_valid_transition := TRUE;
    END IF;

    IF NOT v_valid_transition THEN RAISE EXCEPTION 'INVALID_RIDE_STATUS_TRANSITION'; END IF;

    RETURN QUERY
    UPDATE public.rides R
    SET status = p_new_status, updated_at = now(),
        driver_arrived_at = CASE WHEN p_new_status = 'DRIVER_ARRIVED' THEN now() ELSE R.driver_arrived_at END,
        started_at = CASE WHEN p_new_status = 'IN_PROGRESS' THEN now() ELSE R.started_at END,
        completed_at = CASE WHEN p_new_status = 'COMPLETED' THEN now() ELSE R.completed_at END
    WHERE R.id = p_ride_id AND R.driver_id = v_driver_id AND R.status = v_current_status
    RETURNING R.id, R.status, R.driver_id, R.updated_at, R.driver_arrived_at, R.started_at, R.completed_at;

    IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_RIDE_STATUS_TRANSITION'; END IF;
    IF p_new_status = 'COMPLETED' THEN UPDATE public.drivers SET is_available = true WHERE drivers.id = v_driver_id; END IF;
END;
$$;


-- Administrative actions derive identity exclusively from the JWT/profile.
CREATE OR REPLACE FUNCTION public.admin_reset_driver_pin(p_driver_id uuid, p_new_pin text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF NOT public.is_admin() THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 IF p_new_pin IS NULL OR p_new_pin !~ '^[0-9]{6}$' THEN RAISE EXCEPTION 'INVALID_PIN'; END IF;
 UPDATE public.drivers SET pin_hash = crypt(p_new_pin, gen_salt('bf')) WHERE id = p_driver_id;
 DELETE FROM public.driver_sessions WHERE driver_id = p_driver_id;
END;
$$;
CREATE OR REPLACE FUNCTION public.admin_ban_driver(p_driver_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF NOT public.is_admin() THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 UPDATE public.drivers SET status = 'rejected', is_available = false WHERE id = p_driver_id;
END;
$$;
CREATE OR REPLACE FUNCTION public.admin_delete_driver(p_driver_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF NOT public.is_admin() THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
 IF EXISTS (SELECT 1 FROM public.rides WHERE driver_id = p_driver_id AND status IN
   ('ACCEPTED','DRIVER_ARRIVING','DRIVER_ARRIVED','IN_PROGRESS')) THEN RAISE EXCEPTION 'DRIVER_HAS_ACTIVE_RIDE'; END IF;
 DELETE FROM public.drivers WHERE id = p_driver_id;
END;
$$;
CREATE OR REPLACE FUNCTION public.revoke_rejected_driver_sessions()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
BEGIN
 IF NEW.status <> 'approved' OR NEW.pin_hash IS DISTINCT FROM OLD.pin_hash THEN
   DELETE FROM public.driver_sessions WHERE driver_id = NEW.id;
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER revoke_driver_sessions AFTER UPDATE OF status, pin_hash ON public.drivers
FOR EACH ROW EXECUTE FUNCTION public.revoke_rejected_driver_sessions();

-- Explicit grants: functions otherwise default to PUBLIC execute.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_approve_driver(uuid,text), public.admin_reset_driver_pin(uuid,text),
 public.admin_ban_driver(uuid), public.admin_delete_driver(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.register_driver(text,text,text), public.driver_login(text,text),
 public.driver_logout(uuid), public.get_pending_rides(uuid), public.get_driver_rides(uuid),
 public.get_tracked_ride(uuid,uuid), public.get_ride_driver(uuid,uuid), public.get_driver_profile(uuid),
 public.get_available_drivers(), public.set_driver_availability(uuid,boolean),
 public.accept_ride(uuid,uuid), public.update_driver_ride_status(uuid,text,uuid),
 public.cancel_ride(uuid,uuid), public.create_ride(text,text,text,text,integer,boolean,text,double precision,double precision),
 public.is_valid_cpf(text) TO anon, authenticated;
COMMIT;
