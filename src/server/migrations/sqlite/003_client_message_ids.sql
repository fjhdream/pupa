CREATE TABLE client_message_ids (
	delivery_id text NOT NULL REFERENCES deliveries (id),
	author_id text NOT NULL,
	client_message_id text NOT NULL,
	message_id text NOT NULL,
	PRIMARY KEY (delivery_id, author_id, client_message_id)
);
