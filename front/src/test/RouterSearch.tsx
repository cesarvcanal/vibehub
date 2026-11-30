import { useLocation } from "react-router-dom";

export function RouterSearch() {
  const { search } = useLocation();
  return <output data-testid="url">{search}</output>;
}
