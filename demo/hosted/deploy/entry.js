import { waitUntil } from '@vercel/functions';
import { get, put } from '@vercel/blob';
import { catalogAdapter } from '../adapter.js';

export default catalogAdapter(waitUntil, { get, put });
