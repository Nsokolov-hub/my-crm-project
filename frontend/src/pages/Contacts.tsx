import { Pencil } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../app/Auth';
import { EmailLink, PhoneLinks } from '../components/ContactActions';
import { Collection } from '../components/Collection';
import { RecordForm } from '../components/Form';
import { Button, DetailPairs, ErrorBox, Loading, Modal, PageHeading } from '../components/ui';
import { contactFields } from '../lib/fields';
import { useApi } from '../lib/hooks';

export function ContactCard({
  contactId,
  onClose,
  onSaved,
}: {
  contactId: string;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const auth = useAuth();
  const contact = useApi<import('../lib/types').Entity>(`/contacts/${contactId}`);
  const [editing, setEditing] = useState(false);
  if (editing && contact.data)
    return (
      <RecordForm
        title="Редактировать контакт"
        endpoint={`/contacts/${contactId}`}
        method="PATCH"
        fields={contactFields}
        initial={contact.data}
        extra={{ version: contact.data.version }}
        onClose={() => setEditing(false)}
        onSuccess={() => {
          setEditing(false);
          contact.refresh();
          onSaved?.();
        }}
      />
    );
  return (
    <Modal title={String(contact.data?.name || 'Контакт')} onClose={onClose}>
      <div className="form-body">
        {contact.loading ? (
          <Loading />
        ) : (
          <>
            <ErrorBox error={contact.error} retry={contact.refresh} />
            {contact.data && (
              <DetailPairs
                rendered={{
                  Телефон: <PhoneLinks value={contact.data.phone} />,
                  Почта: <EmailLink value={contact.data.email} />,
                }}
                values={{
                  Контрагент: contact.data.client_name,
                  Имя: contact.data.name,
                  Должность: contact.data.position,
                  Отдел: contact.data.department,
                  'Направление закупок': contact.data.purchase_area,
                  Телефон: contact.data.phone,
                  Почта: contact.data.email,
                  Комментарий: contact.data.comment,
                }}
              />
            )}
            {contact.data && auth.can('clients.write') && (
              <Button variant="secondary" onClick={() => setEditing(true)}>
                <Pencil size={15} /> Редактировать контакт
              </Button>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

export function Contacts() {
  const auth = useAuth();
  const [params, setParams] = useSearchParams();
  const [revision, setRevision] = useState(0);
  const contactId = params.get('contact_id');
  return (
    <>
      <PageHeading
        title="Контакты"
        description="Контактные лица, закупщики и отделы клиентов и поставщиков."
      />
      <Collection
        title="Контактные лица"
        endpoint="/contacts"
        cardsOnMobile
        refreshKey={revision}
        canCreate={auth.can('clients.write')}
        createLabel="Добавить контакт"
        fields={[
          {
            name: 'client_id',
            label: 'Контрагент',
            type: 'select',
            source: '/counterparties?contact_eligible=true',
            required: true,
          },
          ...contactFields,
        ]}
        onSelect={(row) =>
          setParams((current) => {
            const next = new URLSearchParams(current);
            next.set('contact_id', row.id);
            return next;
          })
        }
        columns={[
          { key: 'name', label: 'Имя' },
          { key: 'client_name', label: 'Контрагент' },
          { key: 'position', label: 'Должность' },
          { key: 'department', label: 'Отдел' },
          { key: 'purchase_area', label: 'Направление закупок' },
          { key: 'phone', label: 'Телефон', render: (row) => <PhoneLinks value={row.phone} /> },
          { key: 'email', label: 'Почта', render: (row) => <EmailLink value={row.email} /> },
        ]}
      />
      {contactId && (
        <ContactCard
          contactId={contactId}
          onClose={() =>
            setParams(
              (current) => {
                const next = new URLSearchParams(current);
                next.delete('contact_id');
                return next;
              },
              { replace: true },
            )
          }
          onSaved={() => setRevision((v) => v + 1)}
        />
      )}
    </>
  );
}
