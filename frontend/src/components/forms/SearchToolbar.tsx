import { Search, SlidersHorizontal } from "lucide-react";

interface SearchToolbarProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  status?: string;
  onStatusChange?: (value: string) => void;
  statusOptions?: readonly string[];
}

const DEFAULT_STATUS_OPTIONS = ["All Statuses", "ACTIVE", "DISABLED"] as const;

export function SearchToolbar({
  value,
  onChange,
  placeholder,
  status,
  onStatusChange,
  statusOptions = DEFAULT_STATUS_OPTIONS,
}: SearchToolbarProps) {
  return (
    <div className="filter-bar">
      <label className="filter-search">
        <span className="sr-only">Search records</span>
        <Search className="icon" size={16} />
        <input
          className="control"
          type="search"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
        />
      </label>
      {onStatusChange ? (
        <label className="toolbar-select">
          <SlidersHorizontal size={15} />
          <span className="sr-only">Filter by status</span>
          <select className="control" value={status} onChange={(event) => onStatusChange(event.target.value)}>
            {statusOptions.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
