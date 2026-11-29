-- Invented rows for the ops desk; nothing here comes from the company's database.
INSERT INTO "public"."tickets" ("id", "title", "status", "priority", "assignee", "opened_at") VALUES
  (1, 'Forklift 3 battery will not charge', 'open', 2, 'Priya Raman', '2026-11-20 08:15:00+00'),
  (2, 'Dock door B sticks halfway', 'open', 1, NULL, '2026-11-24 13:40:00+00'),
  (3, 'Label printer out of ribbons', 'closed', 3, 'Allison Mahmood', '2026-11-18 09:05:00+00');
INSERT INTO "public"."ticket_notes" ("id", "ticket_id", "body", "created_at") VALUES
  (1, 1, 'Swapped the charger; still no light.', '2026-11-21 10:00:00+00');
INSERT INTO "public"."staff_notes" ("id", "body") VALUES
  (1, 'The December rota is pinned in the break room.');

-- As the company's own audit trigger does: every ticket change names patchy.actor.
CREATE FUNCTION public.audit_ticket() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.audit_log (actor, action, ticket_id)
  VALUES (current_setting('patchy.actor', true), TG_OP, COALESCE(NEW.id, OLD.id));
  RETURN NULL;
END $$;
CREATE TRIGGER audit_ticket AFTER INSERT OR UPDATE OR DELETE ON public.tickets
  FOR EACH ROW EXECUTE FUNCTION public.audit_ticket();
