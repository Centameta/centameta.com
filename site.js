// Closes the Products menu on Escape or a click elsewhere. The menu opens
// and closes without this file too.
const menu = document.querySelector(".products-menu");
document.addEventListener("click", (event) => {
  if (menu?.open && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !menu?.open) return;
  menu.open = false;
  menu.querySelector("summary").focus();
});
menu?.addEventListener("focusout", (event) => {
  if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
});

// Code and tables that scroll sideways can be scrolled with the keyboard too.
function markScrollers() {
  for (const box of document.querySelectorAll("pre, table, .panel, .table-wrap, .overflow-x-auto")) {
    if (box.scrollWidth > box.clientWidth) box.tabIndex = 0;
    else box.removeAttribute("tabindex");
  }
}
new ResizeObserver(markScrollers).observe(document.body);
