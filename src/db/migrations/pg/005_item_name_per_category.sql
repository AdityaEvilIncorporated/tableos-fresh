-- Item names are unique within a category (the CSV import matches items by category and name),
-- so the same name may appear under two categories.
DROP INDEX menu_items_name_unique;
CREATE UNIQUE INDEX menu_items_name_unique ON menu_items(category_id, lower(name)) WHERE deleted_at IS NULL;
