import { Link } from "react-router-dom";

// Client-side navigation: these paths are pages, not API calls.
export const Breadcrumb = ({ id }: { id: string }) => <Link to={`/users/${id}`}>Back to profile</Link>;
