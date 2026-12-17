import axios from "axios";

// Requests below omit the /api prefix because it lives here.
export const http = axios.create({ baseURL: "/api" });
