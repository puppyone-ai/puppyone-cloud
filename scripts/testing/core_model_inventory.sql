-- Run with read-only access to the full catalog, before and after a cohort.
-- Counts only. A default is a preference, never proof of personal ownership.
-- Each relation is counted independently to avoid multiplying PCs by members.
WITH membership AS (
    SELECT org_id, user_id, count(*) AS copies
    FROM public.org_members
    GROUP BY org_id, user_id
), computers AS (
    SELECT org_id,
           count(*) FILTER (WHERE lifecycle_status <> 'deleting') AS occupied,
           count(*) FILTER (WHERE lifecycle_status = 'deleting') AS deleting
    FROM public.projects
    GROUP BY org_id
), accounts AS (
    SELECT p.user_id, p.default_org_id,
           count(o.id) AS memberships,
           count(o.id) FILTER (WHERE o.id = p.default_org_id) AS matching_defaults
    FROM public.profiles p
    LEFT JOIN membership m ON m.user_id = p.user_id
    LEFT JOIN public.organizations o ON o.id = m.org_id
    GROUP BY p.user_id, p.default_org_id
)
SELECT
    (SELECT count(*) FROM public.organizations) AS organizations,
    (SELECT count(*) FROM accounts) AS accounts,
    (SELECT count(*) FROM accounts WHERE memberships > 1) AS multi_org_accounts,
    (SELECT count(*) FROM accounts WHERE memberships = 0) AS unassigned_accounts,
    (SELECT count(*) FROM accounts WHERE default_org_id IS NOT NULL
        AND matching_defaults = 0) AS invalid_defaults,
    (SELECT count(*) FROM membership WHERE copies > 1) AS duplicate_memberships,
    (SELECT count(*) FROM membership m LEFT JOIN public.organizations o ON o.id = m.org_id
        WHERE o.id IS NULL) AS orphan_memberships,
    (SELECT count(*) FROM public.projects p LEFT JOIN public.organizations o ON o.id = p.org_id
        WHERE o.id IS NULL) AS orphan_computers,
    (SELECT coalesce(sum(occupied), 0) FROM computers) AS occupied_slots,
    (SELECT coalesce(sum(deleting), 0) FROM computers) AS deleting_computers;
