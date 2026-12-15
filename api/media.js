/**
 * Vercel Serverless Function Entry Point — UniMart Cloud Mode Private Media API
 *
 * Isolates per-photo image validation (`sharp`), thumbnail generation, and Private Vercel Blob
 * streaming into 1 dedicated function (function 2 of 12 on Vercel Hobby).
 */

import { handleCloudMediaRequest } from '../server/cloud/handlers/mediaHandlers.js';

export const config = {
  api: {
    bodyParser: false
  }
};

export default async function handler(req, res) {
  await handleCloudMediaRequest(req, res);
}
