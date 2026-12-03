import { Button } from "@infisical/cipher/ui/button";
import { EmptyState } from "@infisical/cipher/ui/empty";

type Props = {
  filters?: boolean;
  onClear?: () => void;
  size?: "default" | "sm";
};

export const NoResultsState = ({ filters, onClear, size = "sm" }: Props) => (
  <EmptyState
    size={size}
    icon="search"
    title={filters ? "No results match your filters" : "No results match your search"}
    actions={
      onClear && (
        <Button variant="outline" onClick={onClear}>
          {filters ? "Clear filters" : "Clear search"}
        </Button>
      )
    }
  />
);
