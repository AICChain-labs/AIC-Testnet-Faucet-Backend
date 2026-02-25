const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const { ethers } = require('ethers');
const axios = require('axios');
const dotenv = require('dotenv');

// Load environment variables
dotenv.config();

const app = express();
const port = process.env.PORT || 3002;

// Middleware
app.use(cors());
app.use(express.json());

// Configuration
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || '1x00000000000000000000AA';
const PRIVATE_KEY = process.env.PRIVATE_KEY;
const RPC_URL = process.env.RPC_URL || 'https://testrpc.aicchain.io';
const AMOUNT_TO_SEND = process.env.AMOUNT_TO_SEND || '1'; // 1 tAIC
const COOLDOWN_HOURS = 24;

// Initialize SQLite Database
const db = new sqlite3.Database('./faucet.db', (err) => {
    if (err) {
        console.error('Error opening database', err);
    } else {
        db.run(`
            CREATE TABLE IF NOT EXISTS requests (
                address TEXT PRIMARY KEY,
                last_request_time INTEGER
            )
        `);
    }
});

// Setup Ethers Provider and Wallet
const provider = new ethers.JsonRpcProvider(RPC_URL);
let wallet;
if (PRIVATE_KEY) {
    wallet = new ethers.Wallet(PRIVATE_KEY, provider);
    console.log(`Faucet Wallet Loaded. Address: ${wallet.address}`);
} else {
    console.warn("WARNING: PRIVATE_KEY is not set in .env. Faucet will not be able to send transactions.");
}

app.post('/api/faucet', async (req, res) => {
    const { address, turnstileToken } = req.body;

    if (!address || !turnstileToken) {
        return res.status(400).json({ error: 'Missing address or Cloudflare verification token.' });
    }

    try {
        // 1. Verify Cloudflare Turnstile Token
        const verifyUrl = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
        const verifyResponse = await axios.post(verifyUrl, `secret=${TURNSTILE_SECRET_KEY}&response=${turnstileToken}`, {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            }
        });

        if (!verifyResponse.data.success) {
            return res.status(400).json({ error: 'Captcha verification failed. Please refresh and try again.' });
        }

        // 2. Validate EVM Address
        if (!ethers.isAddress(address)) {
            return res.status(400).json({ error: 'Invalid EVM Address format.' });
        }

        const normalizedAddress = address.toLowerCase();

        // 3. Check Database for Rate Limit (24 hours)
        db.get('SELECT last_request_time FROM requests WHERE address = ?', [normalizedAddress], async (err, row) => {
            if (err) {
                console.error("Database error", err);
                return res.status(500).json({ error: 'Internal server error.' });
            }

            const now = Date.now();
            const cooldownMs = COOLDOWN_HOURS * 60 * 60 * 1000;

            if (row && (now - row.last_request_time) < cooldownMs) {
                const hoursLeft = ((cooldownMs - (now - row.last_request_time)) / (60 * 60 * 1000)).toFixed(1);
                return res.status(429).json({ error: `Rate limited. Please wait ${hoursLeft} hours before requesting again.` });
            }

            // 4. Send Transaction on Blockchain
            if (!wallet) {
                return res.status(500).json({ error: 'Server Faucet Wallet is not configured properly.' });
            }

            try {
                console.log(`Sending ${AMOUNT_TO_SEND} tAIC to ${normalizedAddress}...`);

                // Fetch the current network fee recommendations
                const feeData = await provider.getFeeData();

                // Add 20% premium to ensure the transaction doesn't get stuck
                // Note: ethers v6 uses BigInt natively for ether values
                const maxPriorityFeePerGas = feeData.maxPriorityFeePerGas ? (feeData.maxPriorityFeePerGas * 120n) / 100n : ethers.parseUnits('3', 'gwei');
                const maxFeePerGas = feeData.maxFeePerGas ? (feeData.maxFeePerGas * 120n) / 100n : ethers.parseUnits('3', 'gwei');

                const tx = await wallet.sendTransaction({
                    to: normalizedAddress,
                    value: ethers.parseEther(AMOUNT_TO_SEND),
                    maxFeePerGas: maxFeePerGas,
                    maxPriorityFeePerGas: maxPriorityFeePerGas,
                    gasLimit: 21000
                });

                console.log(`Transaction sent! Hash: ${tx.hash}`);

                // 5. Update Database Record
                // SQLite upside down syntax workaround for UPSERT
                db.run(`
                    INSERT INTO requests (address, last_request_time) 
                    VALUES (?, ?) 
                    ON CONFLICT(address) DO UPDATE SET last_request_time = ?
                `, [normalizedAddress, now, now], (updateErr) => {
                    if (updateErr) {
                        console.error('Error updating DB', updateErr);
                    }

                    return res.json({
                        success: true,
                        message: 'Tokens successfully sent to your address!',
                        txHash: tx.hash
                    });
                });

            } catch (txError) {
                console.error('Transaction Failed:', txError);
                return res.status(500).json({ error: 'Blockchain network error or Faucet is empty.' });
            }
        });

    } catch (error) {
        console.error('Server error:', error);
        res.status(500).json({ error: 'Internal server error.' });
    }
});

app.listen(port, () => {
    console.log(`Faucet Backend API is running on http://localhost:${port}`);
    console.log(`Rate limit: 1 request per ${COOLDOWN_HOURS} hours`);
});
