import { nextHandlers } from '@bdbrown4/agentgate';
import { gateway } from '../../../agentgate.config';

const handlers = nextHandlers(gateway);

export const GET = handlers.GET;
export const POST = handlers.POST;
export const DELETE = handlers.DELETE;
export const OPTIONS = handlers.OPTIONS;
