#!/bin/bash
set -euo pipefail

echo "======= STARTING DEPLOYMENT ======="

# 1. Update system & check dependencies
sudo apt-get update -y

if ! command -v git &> /dev/null
then
    echo "Git not found. Installing..."
    sudo apt-get install git -y
fi

if ! command -v node &> /dev/null
then
    echo "Node.js not found. Installing Node.js 18..."
    curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
    sudo apt-get install -y nodejs
fi

if ! command -v pm2 &> /dev/null
then
    echo "PM2 not found. Installing PM2 globally..."
    sudo npm install -g pm2
fi

# 2. Setup project folder
TARGET_DIR="/var/www/shoppepay-gateway"

if [ -d "$TARGET_DIR" ]; then
    echo "Directory $TARGET_DIR exists. Pulling latest code..."
    cd "$TARGET_DIR"
    git pull origin main
else
    echo "Cloning repository to $TARGET_DIR..."
    sudo mkdir -p /var/www
    sudo chown -R "$USER":"$USER" /var/www
    git clone https://github.com/ventosilenzioso/shoppepay-api-gateway.git "$TARGET_DIR"
    cd "$TARGET_DIR"
fi

# 3. Handle dependencies
echo "Installing dependencies..."
npm ci --omit=dev || npm install --omit=dev

# 4. Handle .env file
if [ ! -f ".env" ]; then
    echo "Creating .env from template..."
    cp .env.example .env
    echo "Please configure .env (especially DATABASE_URL, SHOPEE_TOKEN, API_KEY, QRIS_STATIC) in $TARGET_DIR/.env later."
    echo "Deployment stopped: .env was just created and still has placeholders."
    exit 0
fi

if ! grep -q '^DATABASE_URL=' .env; then
    echo "ERROR: DATABASE_URL is missing from $TARGET_DIR/.env (Neon PostgreSQL connection string required)."
    exit 1
fi

# 5. Apply database migrations (idempotent, safe to run on every deploy)
echo "Running database migrations..."
npm run db:migrate

# 6. Run under PM2
echo "Starting app under PM2..."
pm2 restart shoppepay-gateway || pm2 start server.js --name "shoppepay-gateway"
pm2 save

echo "======= DEPLOYMENT COMPLETED ======="
echo "Gateway is running on port 4000 (or your custom PORT in .env)."
echo "Log can be viewed using: pm2 logs shoppepay-gateway"
