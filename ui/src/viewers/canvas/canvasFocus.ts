/** The canvas the person used last (clicked or focused), for ⌘Z when nothing has the keyboard. */
let lastCanvas: object | null = null;

/** Marks the canvas `self` stands for as the one used last. */
export const markCanvasUsed = (self: object) => {
  lastCanvas = self;
};

/** Whether the canvas `self` stands for is the one used last. */
export const isLastCanvas = (self: object) => lastCanvas === self;

/** Forgets the canvas `self` stands for, if it was the one used last (it is closing). */
export const forgetCanvas = (self: object) => {
  if (lastCanvas === self) lastCanvas = null;
};
