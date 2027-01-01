/** The code in the seeded "Reading guide": blank lines, indentation, characters HTML escapes, and a line that scrolls. */
export const GUIDE_CODE = `import numpy as np


def windows(y, origins):
    keep = [t for t in origins if t >= 168 and t < len(y) - 24]  # a comment long enough that this line has to scroll

    return np.stack([y[t - 168 : t] for t in keep]) & 1
`;
