-- Partner programme, part 3: where customers of a partner ask for help with the licences it supplied.
ALTER TABLE partners ADD COLUMN support_email text CHECK (support_email = lower(support_email) AND length(support_email) <= 254);
