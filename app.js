// Only for pages saved by a phone before releases had their own folders: swaps in the current page.
if (!sessionStorage.getItem('refreshed')) {
  sessionStorage.setItem('refreshed', '1');
  fetch('./', { cache: 'reload' }).then(() => location.reload());
}
