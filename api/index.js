/**
 * Vercel Serverless Function Entry Point — UniMart Cloud Mode JSON API
 *
 * Consolidates all native `/api/*` JSON routes into 1 serverless function
 * (well under Vercel Hobby's 12-function deployment limit).
 */

import { handleCloudApiRequest } from '../server/cloud/app.js';

export default async function handler(req, res) {
  await handleCloudApiRequest(req, res);
}
