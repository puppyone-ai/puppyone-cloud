-- host_device_register is deliberately idempotent for an owner/key pair.
-- A workbench code must never turn an existing personal Guest into a cloud
-- device or elevate its folder grants. Abort the entire enrollment transaction.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE FUNCTION public.cloud_workbench_guard_guest_device() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF NEW.host_device_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.host_guest_enrollments WHERE device_id = NEW.host_device_id
    ) THEN
        RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.cloud_workbench_guard_guest_device() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_guest_device BEFORE INSERT OR UPDATE OF host_device_id
    ON public.cloud_workbenches FOR EACH ROW
    WHEN (NEW.host_device_id IS NOT NULL)
    EXECUTE FUNCTION public.cloud_workbench_guard_guest_device();
COMMIT;
