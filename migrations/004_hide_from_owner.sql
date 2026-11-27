-- Surprise totale : reservations invisibles pour le createur (deploy.ps1 l'applique ; echoue sans danger si la colonne existe deja)
ALTER TABLE lists ADD COLUMN hide_from_owner INTEGER NOT NULL DEFAULT 0;
