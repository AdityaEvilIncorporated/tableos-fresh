import { Api } from './api.ts';

// Bill actions of the billing task, shared by the billing, shifts and reports specs.
export const billUrl = (id: string, action = '') => `/api/bills/${id}${action}`;
export const getBill = (api: Api, id: string) => api.get(billUrl(id));
export const voidBill = (api: Api, id: string, body: any = {}) => api.post(billUrl(id, '/void'), body);
export const refundBill = (api: Api, id: string, body: any = {}) => api.post(billUrl(id, '/refund'), body);
