-- A Cloud Computer is billed by the time it is on, under catalog kinds such as
-- computer.personal and computer.project. PuppyPay's catalog decides which kinds
-- exist and what they cost, so the meter accepts any computer.* kind besides the
-- original source names. Additive: every existing kind stays valid.
BEGIN;

ALTER TABLE public.runtime_billing_runs DROP CONSTRAINT runtime_billing_runs_kind_check;
ALTER TABLE public.runtime_billing_runs ADD CONSTRAINT runtime_billing_runs_kind_check
    CHECK (runtime_kind = ANY (ARRAY['agent'::text, 'automation'::text, 'sandbox'::text,
                                     'workspace'::text, 'connector'::text])
           OR runtime_kind ~ '^computer\.[a-z][a-z0-9_-]{0,22}$');

COMMIT;
