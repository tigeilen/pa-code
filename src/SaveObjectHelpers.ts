export interface NamedObjectVisibility {
    Name: string;
    isPrivate: boolean;
}

export function objectExistsWithVisibility(
    objects: NamedObjectVisibility[],
    name: string,
    isPrivate: boolean
): boolean {
    const normalizedName = name.trim().toLowerCase();
    return objects.some(object =>
        object.isPrivate === isPrivate
        && object.Name.toLowerCase() === normalizedName
    );
}
