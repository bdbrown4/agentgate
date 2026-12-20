import { waitUntil } from '@vercel/functions';
import { get, put } from '@vercel/blob';
import { catalogAdapter } from '../vercel.js';

export default catalogAdapter(waitUntil, { get, put });
