-- Same as PostgreSQL 006: cancelled sent items point at their cancellation ticket.
ALTER TABLE order_items ADD COLUMN cancel_ticket_id TEXT REFERENCES kitchen_tickets(id);
CREATE INDEX order_items_ticket_idx ON order_items(ticket_id);
CREATE INDEX order_items_cancel_ticket_idx ON order_items(cancel_ticket_id);
