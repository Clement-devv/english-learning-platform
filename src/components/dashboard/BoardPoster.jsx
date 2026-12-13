import { useRef } from 'react';
import { createPortal } from 'react-dom';

export default function BoardPoster({ src, title, onOpenChange }) {
  const dialog = useRef(null);
  return <>
    <img className="fb-img" src={src} alt={title} draggable="false" />
    <button className="fb-view-poster" type="button" onClick={() => {
      dialog.current.showModal();
      onOpenChange?.(true);
    }}>View full image</button>
    {createPortal(<dialog ref={dialog} className="fb-poster-dialog" aria-label={title || 'Board image'}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
      onClose={() => onOpenChange?.(false)}>
      <button type="button" onClick={() => dialog.current.close()}>Close image</button>
      <img src={src} alt={title} />
    </dialog>, document.body)}
  </>;
}
