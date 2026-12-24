CREATE TABLE app.guest_bookings (
  request_key text PRIMARY KEY,
  request_fingerprint text NOT NULL,
  booking_id uuid UNIQUE REFERENCES app.bookings(id),
  contact_name text NOT NULL,
  contact_email text NOT NULL
);

CREATE INDEX guest_bookings_contact_email ON app.guest_bookings(contact_email);
REVOKE ALL ON app.guest_bookings FROM PUBLIC;
